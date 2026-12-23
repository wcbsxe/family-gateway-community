"""One request per backend generation, one attempt per transport dispatch."""

import logging
import os
import re
import sqlite3
import time
import uuid
from contextvars import ContextVar

from fastapi import HTTPException

log = logging.getLogger(__name__)


class Usage:
    def __init__(self, db: sqlite3.Connection, binding: int):
        self.db = db
        self.binding = binding
        self.id = uuid.uuid4().hex
        self.seq = 0
        self.retry = -1
        self.round = 0
        self.pending = False
        self.started = False
        self.route: tuple | None = None
        self.delivery = "unconfirmed"
        self.counts: dict[str, object] = {}
        self.attempt_started_ns: int | None = None

    def write(self, sql: str, *args: object) -> bool:
        try:
            with self.db:
                self.db.execute(sql, args)
            return True
        except sqlite3.Error as exc:
            log.error(
                "family usage write failed, request=%s code=%s",
                self.id,
                getattr(exc, "sqlite_errorname", "unknown"),
            )
            return False

    def reserve(self, sql: str, *args: object) -> None:
        # Do not send new billable work without a committed ledger entry.
        if not self.write(sql, *args):
            raise HTTPException(503, "用量记录暂不可用，请稍后重试")

    def start(self, model: str, stream: bool, complete: bool) -> None:
        if self.started:
            return
        model = model.removeprefix("models/")
        if not re.fullmatch(r"[a-zA-Z0-9._-]{1,120}", model):
            model = "unknown"
        self.reserve(
            "INSERT INTO requests VALUES(?,?,?,?,?,?,?,NULL,'open')",
            self.id,
            os.getenv("AISTUDIO_FAMILY_NODE", "primary"),
            self.binding,
            model,
            stream,
            complete,
            time.time_ns(),
        )

        self.started = True

    def dispatch(self) -> None:
        if not self.started or not self.round:
            return
        self.finish("unknown")
        if self.pending:
            raise HTTPException(503, "上次派发尚未完成记账")
        retry = self.retry + int(self.round == 1)
        started_ns = time.time_ns()
        self.reserve(
            """INSERT INTO attempts(request_id,seq,retry,round,started_ns,state)
            VALUES(?,?,?,?,?,'pending')""",
            self.id,
            self.seq + 1,
            retry,
            self.round,
            started_ns,
        )
        self.retry = retry
        self.seq += 1
        self.pending = True
        self.attempt_started_ns = started_ns
        self.counts = {}
        self.finish_code: int | None = None
        self.output_kind = "unobserved"
        self.outcome = "unknown"
        self._final_state: str | None = None

    def observe(self, code, text, thought, tools, media) -> None:
        if not self.pending:
            return
        self.finish_code = code if type(code) is int and 0 <= code <= 65535 else None
        if tools:
            self.output_kind = "tool"
        elif text or media:
            self.output_kind = "content"
        else:
            self.output_kind = "thinking_only" if thought else "empty"

    def daily_limit(self, dimension: str, account_scope: bool, until: float) -> None:
        if not self.pending:
            return
        from .quota_pools import QuotaPools
        from .quota_window import quota_window

        dimension = dimension if dimension in ("request", "token") else "unknown"
        self.outcome = "daily_" + dimension
        try:
            stamp = time.time_ns()
            now = stamp // 1_000_000
            start = quota_window(now)["start_ms"]
            account, model = self.db.execute(
                "SELECT b.account,r.model FROM requests r JOIN bindings b "
                "ON r.binding=b.version WHERE r.id=?",
                (self.id,),
            ).fetchone()
            pools = QuotaPools.load()
            rows = pools.usage(self.db, start, now + 1, account=account)
            key = pools.resolve(model, stamp)
            selected = [
                v for (_, pool), v in rows.items() if account_scope or pool == key
            ]
            self.write(
                "INSERT OR IGNORE INTO daily_limits VALUES(?,?,?,?,?,?,?,?,?,?)",
                self.id,
                self.seq,
                stamp,
                dimension,
                "account" if account_scope else "pool",
                round(until * 1000),
                *(
                    sum(v[k] for v in selected)
                    for k in ("attempts", "reported", "total_tokens", "partial_tokens")
                ),
            )
        except Exception:
            log.warning("family limit snapshot unavailable, request=%s", self.id)

    def finish(self, state: str) -> None:
        if not self.pending:
            return

        def count(v: object) -> int | None:
            return v if type(v) is int and 0 <= v < 2**63 else None

        p = count(self.counts.get("prompt_tokens"))
        o = count(self.counts.get("completion_tokens"))
        details = self.counts.get("completion_tokens_details")
        thought = (
            count(details.get("reasoning_tokens"))
            if isinstance(details, dict)
            else None
        )
        if state == "reported" and (p is None or o is None):
            state = "unknown"
        # Retry at close without downgrading an already reported result.
        self._final_state = self._final_state or state
        if not self.write(
            """UPDATE attempts SET ended_ns=?,state=?,input_tokens=?,output_tokens=?,
            cached_tokens=?,thinking_tokens=? WHERE request_id=? AND seq=? AND state='pending'""",
            time.time_ns(),
            self._final_state,
            p,
            o,
            count(self.counts.get("cached_tokens")),
            thought,
            self.id,
            self.seq,
        ):
            return
        self.pending = False
        self.write(
            "INSERT OR IGNORE INTO attempt_events VALUES(?,?,?,?,?)",
            self.id,
            self.seq,
            self.finish_code,
            self.output_kind,
            self.outcome,
        )

    def close(self) -> None:
        if not self.started:
            return
        self.finish("unknown")
        if self.pending:
            # Leave open/pending for crash recovery instead of claiming success.
            return
        if self.route:
            self.write(
                "INSERT OR IGNORE INTO delivery_events VALUES(?,?,?,?,?,?,?,?)",
                self.id,
                *self.route,
                self.delivery,
            )
        if self.write(
            "UPDATE requests SET ended_ns=?,state=? WHERE id=? AND state='open'",
            time.time_ns(),
            "closed" if self.seq else "not_sent",
            self.id,
        ):
            self.started = False


current_usage: ContextVar[Usage | None] = ContextVar("family_usage", default=None)


def dispatch(url: str) -> None:
    usage = current_usage.get()
    if usage and url.endswith("/GenerateContent"):
        usage.dispatch()
