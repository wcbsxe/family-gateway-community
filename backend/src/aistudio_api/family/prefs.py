"""Per-member request preferences (silent retry & prompt injection) and group switches."""

from __future__ import annotations

import asyncio
import os
import random
import sqlite3
import time
from collections.abc import Callable
from contextvars import ContextVar
from dataclasses import dataclass

from fastapi import HTTPException

from aistudio_api.domain.errors import (
    AccountRestrictedError,
    AccountVerificationRequiredError,
    AuthError,
    RequestError,
    SessionExpiredError,
    StaleSessionError,
    TransportError,
    UsageLimitExceeded,
    is_transient_rpc_error,
    is_transport_error,
)

from .usage import UsageLedgerError

RETRY_MODES = ("off", "safe", "aggressive")
INJECT_POSITIONS = ("user_tail", "system_suffix", "system_prefix")
MAX_INJECT_TEXT_CHARS = 8000

_S0_MAX_RETRIES = 2
_S1_MAX_RETRIES = 1
_S2_MAX_RETRIES = 2
_TOTAL_MAX_RETRIES = 3
_MIN_REMAINING_BUDGET_S = 15.0

_DEFAULT_FIRST_TIMEOUT_MAX_REDRAWS = 2
_FIRST_TIMEOUT_BACKOFF_S = (2.0, 3.0)

_PRE_DISPATCH_PATTERNS = (
    "local proof minting failed",
    "dial tcp",
    "no such host",
    "temporary failure in name resolution",
    "connection refused",
    "connecttimeout",
    "connecterror",
    "tls handshake timeout",
    "dns",
    "name or service not known",
)

_NON_CONNECT_PATTERNS = (
    "http2: client connection lost",
    "stream ended",
    "readtimeout",
    "html error page",
    "incomplete json",
    "malformed json",
)

_NON_RETRYABLE_EXC = (
    StaleSessionError,
    SessionExpiredError,
    AccountVerificationRequiredError,
    AccountRestrictedError,
    AuthError,
    UsageLimitExceeded,
    UsageLedgerError,
    HTTPException,
    asyncio.CancelledError,
)


@dataclass(frozen=True)
class GroupPrefs:
    retry_enabled: bool = True
    inject_enabled: bool = True
    first_token_redraw_enabled: bool = True
    auto_continue_enabled: bool = True


@dataclass(frozen=True)
class MemberPrefs:
    retry_mode: str = "off"
    inject_enabled: bool = False
    inject_position: str = "user_tail"
    inject_text: str = ""
    inject_skip_non_stream: bool = True
    first_token_redraw_enabled: bool = True
    auto_continue_enabled: bool = False


@dataclass(frozen=True)
class EffectivePrefs:
    retry_mode: str
    inject_enabled: bool
    inject_position: str
    inject_text: str
    inject_skip_non_stream: bool
    group_retry_enabled: bool
    group_inject_enabled: bool
    first_token_redraw_enabled: bool = True
    auto_continue_enabled: bool = False
    group_first_token_redraw_enabled: bool = True
    group_auto_continue_enabled: bool = True


def _normalize_inject_text(raw: str) -> str:
    if not isinstance(raw, str):
        raise ValueError("注入词格式无效")
    if "\x00" in raw:
        raise ValueError("注入词不能包含空字符")
    normalized = raw.replace("\r\n", "\n").replace("\r", "\n")
    if len(normalized) > MAX_INJECT_TEXT_CHARS:
        raise ValueError(f"注入词长度不能超过 {MAX_INJECT_TEXT_CHARS} 字")
    return normalized


def _has_table(db: sqlite3.Connection, name: str) -> bool:
    row = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
    ).fetchone()
    return row is not None


def _table_columns(db: sqlite3.Connection, name: str) -> set[str]:
    return {row[1] for row in db.execute(f"PRAGMA table_info({name})").fetchall()}


def get_group_prefs(db: sqlite3.Connection) -> GroupPrefs:
    if not _has_table(db, "group_prefs"):
        return GroupPrefs()
    cols = _table_columns(db, "group_prefs")
    has_redraw = "first_token_redraw_enabled" in cols
    has_continue = "auto_continue_enabled" in cols
    select_cols = ["retry_enabled", "inject_enabled"]
    if has_redraw:
        select_cols.append("first_token_redraw_enabled")
    if has_continue:
        select_cols.append("auto_continue_enabled")
    row = db.execute(
        f"SELECT {', '.join(select_cols)} FROM group_prefs WHERE id=1"
    ).fetchone()
    if not row:
        return GroupPrefs()
    idx = 2
    redraw = True
    if has_redraw:
        redraw = bool(row[idx])
        idx += 1
    auto_cont = False
    if has_continue:
        auto_cont = bool(row[idx])
    return GroupPrefs(
        retry_enabled=bool(row[0]),
        inject_enabled=bool(row[1]),
        first_token_redraw_enabled=redraw,
        auto_continue_enabled=auto_cont,
    )


def set_group_prefs(
    db: sqlite3.Connection,
    *,
    retry_enabled: bool,
    inject_enabled: bool,
    first_token_redraw_enabled: bool | None = None,
    auto_continue_enabled: bool | None = None,
) -> GroupPrefs:
    if type(retry_enabled) is not bool or type(inject_enabled) is not bool:
        raise ValueError("组开关参数无效")
    if first_token_redraw_enabled is not None and type(first_token_redraw_enabled) is not bool:
        raise ValueError("组开关参数无效")
    if auto_continue_enabled is not None and type(auto_continue_enabled) is not bool:
        raise ValueError("组开关参数无效")
    current = get_group_prefs(db)
    eff_redraw = (
        current.first_token_redraw_enabled
        if first_token_redraw_enabled is None
        else first_token_redraw_enabled
    )
    eff_continue = (
        current.auto_continue_enabled
        if auto_continue_enabled is None
        else auto_continue_enabled
    )
    now_ns = time.time_ns()
    with db:
        db.execute(
            """INSERT INTO group_prefs(
                id, retry_enabled, inject_enabled,
                first_token_redraw_enabled, auto_continue_enabled, updated_ns
            ) VALUES(1, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                retry_enabled=excluded.retry_enabled,
                inject_enabled=excluded.inject_enabled,
                first_token_redraw_enabled=excluded.first_token_redraw_enabled,
                auto_continue_enabled=excluded.auto_continue_enabled,
                updated_ns=excluded.updated_ns""",
            (
                int(retry_enabled),
                int(inject_enabled),
                int(eff_redraw),
                int(eff_continue),
                now_ns,
            ),
        )
    return GroupPrefs(
        retry_enabled=retry_enabled,
        inject_enabled=inject_enabled,
        first_token_redraw_enabled=eff_redraw,
        auto_continue_enabled=eff_continue,
    )


def get_member_prefs(db: sqlite3.Connection, member: int) -> MemberPrefs:
    if not _has_table(db, "member_prefs"):
        return MemberPrefs()
    cols = _table_columns(db, "member_prefs")
    has_redraw = "first_token_redraw_enabled" in cols
    has_continue = "auto_continue_enabled" in cols
    select_cols = [
        "retry_mode",
        "inject_enabled",
        "inject_position",
        "inject_text",
        "inject_skip_non_stream",
    ]
    if has_redraw:
        select_cols.append("first_token_redraw_enabled")
    if has_continue:
        select_cols.append("auto_continue_enabled")
    row = db.execute(
        f"SELECT {', '.join(select_cols)} FROM member_prefs WHERE member=?",
        (member,),
    ).fetchone()
    if not row:
        return MemberPrefs()
    retry_mode = row[0] if row[0] in RETRY_MODES else "off"
    inject_position = row[2] if row[2] in INJECT_POSITIONS else "user_tail"
    inject_text = row[3] if isinstance(row[3], str) else ""
    idx = 5
    redraw = True
    if has_redraw:
        redraw = bool(row[idx])
        idx += 1
    auto_cont = False
    if has_continue:
        auto_cont = bool(row[idx])
    return MemberPrefs(
        retry_mode=retry_mode,
        inject_enabled=bool(row[1]),
        inject_position=inject_position,
        inject_text=inject_text,
        inject_skip_non_stream=bool(row[4]),
        first_token_redraw_enabled=redraw,
        auto_continue_enabled=auto_cont,
    )


def set_member_prefs(
    db: sqlite3.Connection,
    member: int,
    *,
    retry_mode: str,
    inject_enabled: bool,
    inject_position: str,
    inject_text: str,
    inject_skip_non_stream: bool,
    first_token_redraw_enabled: bool | None = None,
    auto_continue_enabled: bool | None = None,
) -> MemberPrefs:
    if retry_mode not in RETRY_MODES:
        raise ValueError("重试档位无效")
    if inject_position not in INJECT_POSITIONS:
        raise ValueError("注入位置无效")
    if type(inject_enabled) is not bool or type(inject_skip_non_stream) is not bool:
        raise ValueError("开关参数无效")
    if first_token_redraw_enabled is not None and type(first_token_redraw_enabled) is not bool:
        raise ValueError("开关参数无效")
    if auto_continue_enabled is not None and type(auto_continue_enabled) is not bool:
        raise ValueError("开关参数无效")
    text = _normalize_inject_text(inject_text)
    if inject_enabled and not text.strip():
        raise ValueError("开启提示词注入前请先填写注入词")
    current = get_member_prefs(db, member)
    eff_redraw = (
        current.first_token_redraw_enabled
        if first_token_redraw_enabled is None
        else first_token_redraw_enabled
    )
    eff_continue = (
        current.auto_continue_enabled
        if auto_continue_enabled is None
        else auto_continue_enabled
    )
    now_ns = time.time_ns()
    with db:
        db.execute(
            """INSERT INTO member_prefs(
                member, retry_mode, inject_enabled, inject_position,
                inject_text, inject_skip_non_stream,
                first_token_redraw_enabled, auto_continue_enabled, updated_ns
            ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(member) DO UPDATE SET
                retry_mode=excluded.retry_mode,
                inject_enabled=excluded.inject_enabled,
                inject_position=excluded.inject_position,
                inject_text=excluded.inject_text,
                inject_skip_non_stream=excluded.inject_skip_non_stream,
                first_token_redraw_enabled=excluded.first_token_redraw_enabled,
                auto_continue_enabled=excluded.auto_continue_enabled,
                updated_ns=excluded.updated_ns""",
            (
                member,
                retry_mode,
                int(inject_enabled),
                inject_position,
                text,
                int(inject_skip_non_stream),
                int(eff_redraw),
                int(eff_continue),
                now_ns,
            ),
        )
    return MemberPrefs(
        retry_mode=retry_mode,
        inject_enabled=inject_enabled,
        inject_position=inject_position,
        inject_text=text,
        inject_skip_non_stream=inject_skip_non_stream,
        first_token_redraw_enabled=eff_redraw,
        auto_continue_enabled=eff_continue,
    )


current_pool_request: ContextVar[bool] = ContextVar(
    "family_pool_request", default=False
)


def get_effective_prefs(
    db: sqlite3.Connection,
    member: int,
    *,
    pool_request: bool | None = None,
) -> EffectivePrefs:
    gp = get_group_prefs(db)
    is_pool = current_pool_request.get() if pool_request is None else bool(pool_request)
    if is_pool:
        # Shared-pool calls must never apply contributor's personal prompt injection or retry toggles.
        return EffectivePrefs(
            retry_mode="off",
            inject_enabled=False,
            inject_position="user_tail",
            inject_text="",
            inject_skip_non_stream=True,
            group_retry_enabled=gp.retry_enabled,
            group_inject_enabled=gp.inject_enabled,
            first_token_redraw_enabled=bool(gp.first_token_redraw_enabled),
            auto_continue_enabled=False,
            group_first_token_redraw_enabled=gp.first_token_redraw_enabled,
            group_auto_continue_enabled=gp.auto_continue_enabled,
        )
    mp = get_member_prefs(db, member)
    return EffectivePrefs(
        retry_mode=mp.retry_mode if gp.retry_enabled else "off",
        inject_enabled=bool(
            gp.inject_enabled and mp.inject_enabled and mp.inject_text.strip()
        ),
        inject_position=mp.inject_position,
        inject_text=mp.inject_text,
        inject_skip_non_stream=mp.inject_skip_non_stream,
        group_retry_enabled=gp.retry_enabled,
        group_inject_enabled=gp.inject_enabled,
        first_token_redraw_enabled=bool(
            gp.first_token_redraw_enabled and mp.first_token_redraw_enabled
        ),
        auto_continue_enabled=bool(
            gp.auto_continue_enabled and mp.auto_continue_enabled
        ),
        group_first_token_redraw_enabled=gp.first_token_redraw_enabled,
        group_auto_continue_enabled=gp.auto_continue_enabled,
    )


def member_prefs_summary(prefs: MemberPrefs) -> dict[str, object]:
    """Privacy-safe admin summary. Never exposes inject_text content."""
    return {
        "retry_mode": prefs.retry_mode,
        "inject_enabled": prefs.inject_enabled,
        "inject_position": prefs.inject_position,
        "inject_chars": len(prefs.inject_text),
        "inject_skip_non_stream": prefs.inject_skip_non_stream,
        "first_token_redraw_enabled": prefs.first_token_redraw_enabled,
        "auto_continue_enabled": prefs.auto_continue_enabled,
    }


def member_prefs_payload(db: sqlite3.Connection, member: int) -> dict[str, object]:
    gp = get_group_prefs(db)
    mp = get_member_prefs(db, member)
    return {
        "retry_mode": mp.retry_mode,
        "inject_enabled": mp.inject_enabled,
        "inject_position": mp.inject_position,
        "inject_text": mp.inject_text,
        "inject_skip_non_stream": mp.inject_skip_non_stream,
        "first_token_redraw_enabled": mp.first_token_redraw_enabled,
        "auto_continue_enabled": mp.auto_continue_enabled,
        "group_retry_enabled": gp.retry_enabled,
        "group_inject_enabled": gp.inject_enabled,
        "group_first_token_redraw_enabled": gp.first_token_redraw_enabled,
        "group_auto_continue_enabled": gp.auto_continue_enabled,
    }


def http_status_of(exc: Exception) -> int | None:
    """Return structured HTTP status when attached to RequestError or TransportError."""
    if isinstance(exc, (RequestError, TransportError)):
        status = getattr(exc, "status", None)
        if type(status) is int and status > 0:
            return status
    return None


def stage_allowed(mode: str, stage: str) -> bool:
    """Check whether the active retry mode still authorizes the given retry stage."""
    if mode not in ("safe", "aggressive"):
        return False
    if stage in ("s0_connect", "s1_blip"):
        return True
    if stage == "s2_503":
        return mode == "aggressive"
    return False


def is_pre_dispatch_or_connect_error(
    exc: Exception, *, dispatched_this_attempt: bool
) -> bool:
    """True when the request provably never entered Google's generation queue."""
    if http_status_of(exc) is not None:
        return False
    if not dispatched_this_attempt:
        return is_transport_error(exc)
    if not is_transport_error(exc):
        return False
    msg = str(exc).lower()
    if any(pat in msg for pat in _NON_CONNECT_PATTERNS):
        return False
    return any(pat in msg for pat in _PRE_DISPATCH_PATTERNS)


class SilentRetryState:
    """Per-request state machine for opt-in state-signal silent retries."""

    def __init__(self) -> None:
        self.s0_used = 0
        self.s1_used = 0
        self.s2_used = 0
        self.total_used = 0

    def plan(
        self,
        exc: Exception,
        *,
        mode: str,
        dispatched_this_attempt: bool,
        upstream_seen: bool,
        client_emitted: bool,
        attempt: int,
        max_retries: int,
        remaining_budget_s: float | None,
        rng: Callable[[float, float], float] = random.uniform,
    ) -> tuple[str, float] | None:
        """Pure, non-mutating retry decision. Call commit(stage) only after re-checks pass."""
        if mode not in ("safe", "aggressive"):
            return None
        if attempt >= max_retries - 1 or self.total_used >= _TOTAL_MAX_RETRIES:
            return None
        if client_emitted or upstream_seen:
            return None
        if isinstance(exc, _NON_RETRYABLE_EXC):
            return None

        status = http_status_of(exc)
        stage: str | None = None
        delay = 0.0

        if status is not None:
            # Structured HTTP status takes strict precedence over generic transport fallbacks.
            if status == 504:
                return None
            if status == 503:
                if mode != "aggressive" or self.s2_used >= _S2_MAX_RETRIES:
                    return None
                stage = "s2_503"
                base = 10.0 if self.s2_used == 0 else 20.0
                delay = max(1.0, round(base + rng(-2.0, 2.0), 2))
            elif is_transient_rpc_error(exc) or status in (500, 502):
                if self.s1_used >= _S1_MAX_RETRIES:
                    return None
                stage = "s1_blip"
                delay = 2.0
            else:
                return None
        elif is_pre_dispatch_or_connect_error(
            exc, dispatched_this_attempt=dispatched_this_attempt
        ):
            if self.s0_used >= _S0_MAX_RETRIES:
                return None
            stage = "s0_connect"
            delay = 1.5 if self.s0_used == 0 else 3.0
        elif is_transport_error(exc):
            if self.s1_used >= _S1_MAX_RETRIES:
                return None
            stage = "s1_blip"
            delay = 2.0
        else:
            return None

        if (
            remaining_budget_s is not None
            and remaining_budget_s <= delay + _MIN_REMAINING_BUDGET_S
        ):
            return None

        return stage, delay

    def commit(self, stage: str) -> int:
        """Consume retry counters only once post-sleep verification succeeds."""
        if self.total_used >= _TOTAL_MAX_RETRIES:
            raise ValueError("silent retry total budget exhausted")
        if stage == "s0_connect":
            if self.s0_used >= _S0_MAX_RETRIES:
                raise ValueError("s0 retry budget exhausted")
            self.s0_used += 1
        elif stage == "s1_blip":
            if self.s1_used >= _S1_MAX_RETRIES:
                raise ValueError("s1 retry budget exhausted")
            self.s1_used += 1
        elif stage == "s2_503":
            if self.s2_used >= _S2_MAX_RETRIES:
                raise ValueError("s2 retry budget exhausted")
            self.s2_used += 1
        else:
            raise ValueError(f"unknown retry stage: {stage}")
        self.total_used += 1
        return self.total_used

    def decide(
        self,
        exc: Exception,
        *,
        mode: str,
        dispatched_this_attempt: bool,
        upstream_seen: bool,
        client_emitted: bool,
        attempt: int,
        max_retries: int,
        remaining_budget_s: float | None,
        rng: Callable[[float, float], float] = random.uniform,
    ) -> tuple[str, float] | None:
        decision = self.plan(
            exc,
            mode=mode,
            dispatched_this_attempt=dispatched_this_attempt,
            upstream_seen=upstream_seen,
            client_emitted=client_emitted,
            attempt=attempt,
            max_retries=max_retries,
            remaining_budget_s=remaining_budget_s,
            rng=rng,
        )
        if decision is None:
            return None
        self.commit(decision[0])
        return decision


def first_timeout_max_redraws() -> int:
    """Read max first-token timeout redraw count from env (0 disables)."""
    raw = os.environ.get("FAMILY_FIRST_TIMEOUT_MAX_REDRAWS")
    if raw is None or not raw.strip():
        return _DEFAULT_FIRST_TIMEOUT_MAX_REDRAWS
    try:
        value = int(raw.strip())
    except ValueError:
        return _DEFAULT_FIRST_TIMEOUT_MAX_REDRAWS
    return max(0, value)


class FirstTokenRedrawState:
    """Per-request state machine for default-on first-token timeout redraws.

    Applies to all members by default, gated only by ``group_retry_enabled``
    (the admin group master switch), not by per-member ``retry_mode``.
    """

    def __init__(self, max_redraws: int | None = None) -> None:
        self.max_redraws = (
            first_timeout_max_redraws()
            if max_redraws is None
            else max(0, int(max_redraws))
        )
        self.used = 0

    def plan(
        self,
        *,
        seen: bool = False,
        client_emitted: bool = False,
        group_retry_enabled: bool = True,
        remaining_budget_s: float | None = None,
    ) -> float | None:
        """Return short backoff delay (2.0s, 3.0s) if redraw is allowed, else None."""
        if not group_retry_enabled or seen or client_emitted:
            return None
        if self.used >= self.max_redraws:
            return None
        delay = (
            _FIRST_TIMEOUT_BACKOFF_S[self.used]
            if self.used < len(_FIRST_TIMEOUT_BACKOFF_S)
            else _FIRST_TIMEOUT_BACKOFF_S[-1]
        )
        if (
            remaining_budget_s is not None
            and remaining_budget_s <= delay + _MIN_REMAINING_BUDGET_S
        ):
            return None
        return delay

    def commit(self) -> int:
        """Consume one redraw slot after post-sleep re-checks succeed."""
        if self.used >= self.max_redraws:
            raise ValueError("first-token redraw budget exhausted")
        self.used += 1
        return self.used

    def decide(
        self,
        *,
        seen: bool = False,
        client_emitted: bool = False,
        group_retry_enabled: bool = True,
        remaining_budget_s: float | None = None,
    ) -> float | None:
        delay = self.plan(
            seen=seen,
            client_emitted=client_emitted,
            group_retry_enabled=group_retry_enabled,
            remaining_budget_s=remaining_budget_s,
        )
        if delay is None:
            return None
        self.commit()
        return delay
