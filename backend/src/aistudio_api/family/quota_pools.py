"""家庭组只读额度池。按实际账号和事件时间归属，不参与生成或限流。"""

import re
import sqlite3
import tomllib
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from aistudio_api.infrastructure.account.cookie_parser import normalize_benefit_tier
from aistudio_api.infrastructure.config import normalize_model_name

DEFAULT_CONFIG = (
    Path(__file__).resolve().parents[3] / "defaults/family_quota_pools.toml"
)

ESTIMATE_MIN_WAIT_NS = 10 * 1_000_000_000
ESTIMATE_EXCLUDED_OUTCOMES = (
    "daily_request",
    "daily_token",
    "daily_unknown",
    "rate_limited",
)
ESTIMATE_QUEUE_OUTCOMES = (
    "overloaded",
    "timeout",
    "stream_interrupted",
    "interrupted",
)


def has_attempt_estimates(db: sqlite3.Connection) -> bool:
    return (
        db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempt_estimates'"
        ).fetchone()
        is not None
    )


@dataclass(frozen=True)
class Reference:
    requests: int
    tokens: int
    source: str = "community"
    enforcement: str = "advisory"


def _name(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[a-z0-9._-]{1,120}", value):
        raise ValueError(f"invalid model name: {value!r}")
    return value


class QuotaPools:
    def __init__(self, config: dict):
        if (
            config.get("source") != "community"
            or config.get("enforcement") != "advisory"
        ):
            raise ValueError("only advisory community limits are supported")
        pools = config.get("pools")
        if (
            not isinstance(pools, dict)
            or not pools
            or config.keys() - {"source", "enforcement", "pools", "changes"}
        ):
            raise ValueError("invalid pool configuration")
        self.aliases: dict[str, str] = {}
        self.references: dict[tuple[str, str], Reference] = {}
        self.changes: dict[str, list[tuple[int, str]]] = defaultdict(list)
        for pool, rule in pools.items():
            if not isinstance(rule, dict):
                raise ValueError(f"invalid pool: {pool}")
            aliases = rule.get("aliases", [])
            if not isinstance(aliases, list) or rule.keys() - {
                "aliases",
                "Pro",
                "Ultra",
            }:
                raise ValueError(f"invalid pool rule: {pool}")
            for name in [pool, *aliases]:
                if _name(name) in self.aliases:
                    raise ValueError(f"duplicate model: {name}")
                self.aliases[name] = pool
            for tier in ("Pro", "Ultra"):
                if tier not in rule:
                    continue
                limits = rule[tier]
                if (
                    not isinstance(limits, dict)
                    or limits.keys() != {"requests", "tokens"}
                    or any(type(n) is not int or n <= 0 for n in limits.values())
                ):
                    raise ValueError(f"invalid limits: {pool}/{tier}")
                self.references[pool, tier] = Reference(**limits)

        changes = config.get("changes", [])
        if not isinstance(changes, list):
            raise ValueError("expected a list of model changes")
        for change in changes:
            if not isinstance(change, dict) or change.keys() != {
                "model",
                "pool",
                "effective_at",
            }:
                raise ValueError("invalid model change")
            model = _name(change["model"])
            target = _name(change["pool"])
            when = change["effective_at"]
            if (
                target not in pools
                or not isinstance(when, datetime)
                or when.tzinfo is None
            ):
                raise ValueError(f"unknown pool or missing timezone: {model}")
            delta = when - datetime(1970, 1, 1, tzinfo=UTC)
            ns = (
                (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds
            ) * 1000
            history = self.changes[model]
            if history and ns <= history[-1][0]:
                raise ValueError(f"changes must be chronological: {model}")
            history.append((ns, target))

    @classmethod
    def load(cls, path: Path = DEFAULT_CONFIG) -> "QuotaPools":
        with path.open("rb") as file:
            return cls(tomllib.load(file))

    def resolve(self, model: str, at_ns: int) -> str:
        raw = normalize_model_name(model)
        name = raw
        if raw not in self.aliases and raw not in self.changes:
            name = re.sub(r"-(high|low)$", "", raw.removeprefix("完整输出-"))
        for since, target in reversed(self.changes.get(name, ())):
            if at_ns >= since:
                return target
        # 未知模型保留完整标识，不能仅凭名称相似合并到现有池。
        return self.aliases.get(name, raw)

    def reference(self, pool: str, tier: str | None) -> Reference | None:
        normalized = normalize_benefit_tier(tier)
        if normalized == "Ultra_20X":
            normalized = "Ultra"
        return self.references.get((pool, normalized))

    def usage(
        self,
        db: sqlite3.Connection,
        start_ms: int,
        end_ms: int,
        *,
        member: int | None = None,
        account: str | None = None,
    ) -> dict[tuple[str, str], Counter]:
        """内部结果按 (实际账号, 池名) 分组；成员查询与账号查询必须二选一。"""
        if (member is None) == (account is None):
            raise ValueError("select one scope")
        if not 0 <= start_ms < end_ms <= (2**63 - 1) // 1_000_000:
            raise ValueError("invalid time range")
        scope = "b.member=?" if member is not None else "b.account=?"
        args = (
            member if member is not None else account,
            start_ms * 1_000_000,
            end_ms * 1_000_000,
        )
        # 请求和派发分别切窗。一次生成可以跨周期，也可能没有派发。
        est_join = (
            "LEFT JOIN attempt_estimates est ON est.request_id=b.request_id AND est.seq=b.seq"
            if has_attempt_estimates(db)
            else ""
        )
        est_col = "est.est_input_tokens" if est_join else "NULL"
        rows = db.execute(
            f"""
            SELECT b.account,r.model,r.started_ns,r.state,NULL,NULL,NULL,NULL,NULL,NULL,NULL
            FROM requests r JOIN bindings b ON b.version=r.binding
            WHERE {scope} AND r.started_ns>=? AND r.started_ns<?
            UNION ALL
            SELECT b.account,b.model,b.started_ns,b.state,b.round,b.retry,
                   b.input_tokens,b.output_tokens,b.ended_ns,ae.outcome,{est_col}
            FROM usage_by_attempt b
            LEFT JOIN attempt_events ae ON ae.request_id=b.request_id AND ae.seq=b.seq
            {est_join}
            WHERE {scope} AND b.started_ns>=? AND b.started_ns<?
        """,
            args + args,
        )
        groups = defaultdict(Counter)
        for (
            aid,
            model,
            stamp,
            state,
            number,
            retry,
            inputs,
            outputs,
            ended_ns,
            outcome,
            est_tokens,
        ) in rows:
            counts = groups[aid, self.resolve(model, stamp)]
            if number is None:
                counts["requests"] += 1
                counts["not_sent"] += state == "not_sent"
                continue
            counts["attempts"] += 1
            counts["continuations"] += number > 1
            counts["retries"] += number == 1 and retry > 0
            counts[state] += 1
            if state == "unknown" and (inputs is not None or outputs is not None):
                counts["partial"] += 1
                counts["partial_tokens"] += (inputs or 0) + (outputs or 0)
            elif (
                state == "unknown"
                and inputs is None
                and outputs is None
                and est_tokens is not None
                and est_tokens > 0
            ):
                outcome_val = outcome or "unknown"
                if outcome_val not in ESTIMATE_EXCLUDED_OUTCOMES and (
                    outcome_val in ESTIMATE_QUEUE_OUTCOMES
                    or (ended_ns is not None and (ended_ns - stamp) >= ESTIMATE_MIN_WAIT_NS)
                ):
                    counts["estimated_unknown"] += 1
                    counts["estimated_unknown_tokens"] += est_tokens
            if state == "reported":
                counts["input_tokens"] += inputs
                counts["output_tokens"] += outputs
                counts["total_tokens"] += inputs + outputs
        return dict(groups)
