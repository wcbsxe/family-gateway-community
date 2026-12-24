"""One request per backend generation, one attempt per transport dispatch."""

import json
import logging
import os
import re
import sqlite3
import time
import uuid
from collections.abc import Callable
from contextvars import ContextVar

from fastapi import HTTPException

from aistudio_api.infrastructure.gateway.wire_spec import PartIndex, TopLevelIndex

log = logging.getLogger(__name__)

_MEDIA_EST_TOKENS = 258
_MAX_EST_TOKENS = 2**62
_REST_MEDIA_KEYS = ("inlineData", "inline_data", "fileData", "file_data")
_REST_STRUCT_KEYS = (
    "functionCall",
    "function_call",
    "functionResponse",
    "function_response",
    "executableCode",
    "executable_code",
    "codeExecutionResult",
    "code_execution_result",
)


def _count_string_bytes(value: object) -> int:
    total = 0
    stack: list[object] = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, str):
            total += len(item.encode("utf-8", errors="ignore"))
        elif isinstance(item, list):
            stack.extend(item)
        elif isinstance(item, dict):
            stack.extend(item.values())
    return total


def _estimate_wire_part(part: object) -> tuple[int, int]:
    if not isinstance(part, list):
        return 0, 0
    text_bytes = 0
    media_tokens = 0
    length = len(part)
    if length > PartIndex.TEXT and isinstance(part[PartIndex.TEXT], str):
        text_bytes += len(part[PartIndex.TEXT].encode("utf-8", errors="ignore"))
    for idx in (PartIndex.INLINE_DATA, PartIndex.FILE_DATA, PartIndex.EXTERNAL_MEDIA):
        if length > idx and isinstance(part[idx], (list, str)) and part[idx]:
            media_tokens += _MEDIA_EST_TOKENS
    for idx in (
        PartIndex.FUNCTION_CALL,
        PartIndex.FUNCTION_RESPONSE,
        PartIndex.EXECUTABLE_CODE,
        PartIndex.CODE_RESULT,
        PartIndex.FUNCTION_CALL_ALT,
        PartIndex.FUNCTION_RESPONSE_ALT,
    ):
        if length > idx and isinstance(part[idx], list):
            text_bytes += _count_string_bytes(part[idx])
    return text_bytes, media_tokens


def _estimate_wire_contents(raw_contents: object) -> tuple[int, int]:
    if not isinstance(raw_contents, list):
        return 0, 0
    text_bytes = 0
    media_tokens = 0
    for content in raw_contents:
        if not isinstance(content, list) or not content:
            continue
        raw_parts = content[0]
        if not isinstance(raw_parts, list):
            continue
        for part in raw_parts:
            tb, mt = _estimate_wire_part(part)
            text_bytes += tb
            media_tokens += mt
    return text_bytes, media_tokens


def _estimate_wire_system_instruction(raw_instruction: object) -> tuple[int, int]:
    if not isinstance(raw_instruction, list) or not raw_instruction:
        return 0, 0
    if len(raw_instruction) >= 2 and isinstance(raw_instruction[1], str):
        return _estimate_wire_contents([raw_instruction])
    text_bytes = 0
    media_tokens = 0
    for part in raw_instruction:
        tb, mt = _estimate_wire_part(part)
        text_bytes += tb
        media_tokens += mt
    return text_bytes, media_tokens


def _estimate_rest_parts(raw_contents: object) -> tuple[int, int]:
    if isinstance(raw_contents, dict):
        items: list[object] = [raw_contents]
    elif isinstance(raw_contents, list):
        items = raw_contents
    else:
        return 0, 0
    text_bytes = 0
    media_tokens = 0
    for content in items:
        if not isinstance(content, dict):
            continue
        parts = content.get("parts")
        if not isinstance(parts, list):
            continue
        for part in parts:
            if not isinstance(part, dict):
                continue
            text = part.get("text")
            if isinstance(text, str):
                text_bytes += len(text.encode("utf-8", errors="ignore"))
            for key in _REST_MEDIA_KEYS:
                if part.get(key):
                    media_tokens += _MEDIA_EST_TOKENS
            for key in _REST_STRUCT_KEYS:
                val = part.get(key)
                if val is not None:
                    text_bytes += _count_string_bytes(val)
    return text_bytes, media_tokens


def estimate_wire_input_tokens(body: str | None) -> int | None:
    """Zero-dep wire-structure estimate of input tokens. Stores only an integer, never content."""
    if not isinstance(body, str) or not body.strip():
        return None
    try:
        parsed = json.loads(body)
    except (TypeError, ValueError):
        raw_bytes = len(body.encode("utf-8", errors="ignore"))
        return min(_MAX_EST_TOKENS, max(1, (raw_bytes + 3) // 4)) if raw_bytes else None

    if parsed == [] or parsed == {}:
        return None

    text_bytes = 0
    media_tokens = 0
    if (
        isinstance(parsed, list)
        and len(parsed) > TopLevelIndex.CONTENTS
        and isinstance(parsed[TopLevelIndex.CONTENTS], list)
    ):
        tb, mt = _estimate_wire_contents(parsed[TopLevelIndex.CONTENTS])
        text_bytes += tb
        media_tokens += mt
        if len(parsed) > TopLevelIndex.SYSTEM_INSTRUCTION:
            tb, mt = _estimate_wire_system_instruction(
                parsed[TopLevelIndex.SYSTEM_INSTRUCTION]
            )
            text_bytes += tb
            media_tokens += mt
        if len(parsed) > TopLevelIndex.TOOLS and parsed[TopLevelIndex.TOOLS]:
            text_bytes += _count_string_bytes(parsed[TopLevelIndex.TOOLS])
    elif isinstance(parsed, dict) and any(
        k in parsed for k in ("contents", "systemInstruction", "system_instruction", "tools")
    ):
        for key in ("contents", "systemInstruction", "system_instruction"):
            if key in parsed:
                tb, mt = _estimate_rest_parts(parsed[key])
                text_bytes += tb
                media_tokens += mt
        if parsed.get("tools"):
            text_bytes += _count_string_bytes(parsed["tools"])
    else:
        raw_bytes = len(body.encode("utf-8", errors="ignore"))
        return min(_MAX_EST_TOKENS, max(1, (raw_bytes + 3) // 4)) if raw_bytes else None

    if text_bytes == 0 and media_tokens == 0:
        return None
    return min(_MAX_EST_TOKENS, max(1, (text_bytes + 3) // 4 + media_tokens))


class UsageLedgerError(HTTPException):
    """Raised when the family usage ledger cannot persist a required record."""


class Usage:
    def __init__(
        self,
        db: sqlite3.Connection,
        binding: int,
        *,
        before_dispatch: Callable[[], None] | None = None,
    ):
        self.db = db
        self.binding = binding
        self._before_dispatch = before_dispatch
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
        self.delivery_written = False
        self.est_input_tokens: int | None = None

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
            raise UsageLedgerError(503, "用量记录暂不可用，请稍后重试")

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

    def dispatch(self, est_input_tokens: int | None = None) -> None:
        if not self.started or not self.round:
            return
        if self._before_dispatch is not None:
            self._before_dispatch()
        self.finish("unknown")
        if self.pending:
            raise UsageLedgerError(503, "上次派发尚未完成记账")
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
        self.est_input_tokens = (
            est_input_tokens
            if type(est_input_tokens) is int and 0 < est_input_tokens <= _MAX_EST_TOKENS
            else None
        )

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
        if thought is None:
            thought = count(self.counts.get("thinking_tokens"))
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
        if (
            self._final_state == "unknown"
            and p is None
            and o is None
            and self.est_input_tokens
        ):
            self.write(
                "INSERT OR IGNORE INTO attempt_estimates VALUES(?,?,?)",
                self.id,
                self.seq,
                self.est_input_tokens,
            )

    def close(self) -> None:
        if not self.started:
            return
        self.finish("unknown")
        if self.pending:
            # Leave open/pending for crash recovery instead of claiming success.
            return
        if self.route:
            self.delivery_written = self.write(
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


def dispatch(url: str, body: str | None = None) -> None:
    usage = current_usage.get()
    if usage and url.endswith("/GenerateContent"):
        est = estimate_wire_input_tokens(body)
        usage.dispatch(est_input_tokens=est)
