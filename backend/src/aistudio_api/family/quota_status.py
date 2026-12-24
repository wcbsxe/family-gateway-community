"""按当前绑定估算剩余量。只返回本人明细，不参与路由决策。"""

import sqlite3
from collections import Counter
from dataclasses import asdict

from .quota_pools import QuotaPools
from .quota_window import quota_window


def _daily(pools: QuotaPools, pool: str, stats: dict, now_ms: int) -> dict | None:
    active = []
    for model, row in stats.items():
        until = round(row.get("cooldown_until", 0) * 1000)
        if row.get("last_limit_unit") != "day" or until <= now_ms:
            continue
        used = row.get("last_limit_at") or row.get("last_used", 0)
        if model != "general" and pools.resolve(model, int(used * 1e9)) != pool:
            continue
        dimension = row.get("last_limit_dimension")
        retry = row.get("last_limit_retry_after") or 0
        # 调度器可能保留上一次 429 的 retry_after。仅在时间吻合时标为上游指示。
        explicit = retry > 0 and abs((used + retry) * 1000 - until) <= 1000
        active.append(
            {
                "until_ms": until,
                "scope": "account" if model == "general" else "pool",
                "dimension": dimension
                if dimension in ("request", "token")
                else "unknown",
                "source": "upstream_retry" if explicit else "scheduler",
            }
        )
    return max(active, key=lambda item: item["until_ms"], default=None)


def quota_status(
    db: sqlite3.Connection,
    pools: QuotaPools,
    member: int,
    models: list[str],
    now_ms: int,
    tiers: dict[str, str],
    daily_models: dict[str, dict],
) -> dict:
    """输入为可信的在售模型、按账号索引的套餐和调度器 daily_models 快照。"""
    if not db.in_transaction:
        raise ValueError("start a read transaction before querying quota")
    binding = db.execute(
        "SELECT account,shared FROM bindings WHERE member=? AND ended_ns IS NULL",
        (member,),
    ).fetchone()
    if not binding:
        raise LookupError("no current binding")
    account, shared = binding
    window = quota_window(now_ms)
    bounds = (window["start_ms"], now_ms + 1)
    own = pools.usage(db, *bounds, member=member)
    usage = pools.usage(db, *bounds, account=account)
    results = {}
    for pool in sorted({pools.resolve(m, now_ms * 1_000_000) for m in models}):
        counts = usage.get((account, pool), Counter())
        personal = own.get((account, pool), Counter())
        ref = pools.reference(pool, tiers.get(account))
        daily = _daily(pools, pool, daily_models.get(account, {}), now_ms)
        remaining = None
        if ref:
            remaining = {
                "requests": max(0, ref.requests - counts["attempts"]),
                "tokens": max(0, ref.tokens - counts["total_tokens"] - counts["partial_tokens"]),
                "conservative_tokens": max(
                    0,
                    ref.tokens
                    - counts["total_tokens"]
                    - counts["partial_tokens"]
                    - counts["estimated_unknown_tokens"],
                ),
            }
        results[pool] = {
            "personal": {
                key: personal[key]
                for key in (
                    "attempts",
                    "reported",
                    "partial",
                    "partial_tokens",
                    "estimated_unknown",
                    "estimated_unknown_tokens",
                    "pending",
                    "unknown",
                    "input_tokens",
                    "output_tokens",
                    "total_tokens",
                )
            },
            "reference": asdict(ref) if ref else None,
            "estimated_remaining": remaining,
            "unreceipted": counts["unknown"] - counts["partial"],
            "pending": counts["pending"],
            "estimated_unknown": counts["estimated_unknown"],
            "estimated_unknown_tokens": counts["estimated_unknown_tokens"],
            "incomplete": bool(counts["unknown"] or counts["pending"]),
            "daily_cooldown": daily,
        }
    return {"window": window, "shared": bool(shared), "pools": results}
