"""家庭组生成请求共用的时限。只记录时间和计数，不保存生成内容。"""

import asyncio
import logging
import math
import os
from contextlib import asynccontextmanager
from contextvars import ContextVar
from typing import NamedTuple

from fastapi import HTTPException

logger = logging.getLogger("family.guard")

DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL = (
    "连续 3 次上游排队均未开始思考，已主动取消等待。"
    "当前该模型节点较拥挤，建议稍等片刻重试，或先切换低思考档位 / 其他模型。"
)

POST_FIRST_BUFFERED_LOW_S = 550.0
POST_FIRST_BUFFERED_DEFAULT_S = 600.0

_DEFAULT_FIRST_TIMEOUT_FAST_S = 90.0
_DEFAULT_FIRST_TIMEOUT_NEON_S = 120.0
_DEFAULT_FIRST_TIMEOUT_NEON_LONG_S = 150.0
_DEFAULT_FIRST_TIMEOUT_CARBON_S = 150.0
_DEFAULT_FIRST_TIMEOUT_CARBON_LONG_S = 180.0
_DEFAULT_LONG_CONTEXT_TOKEN_THRESHOLD = 200_000

_FAST_MODELS = frozenset({"gemini-3.8-flash", "gemini-helium", "gemini-4-hydrogen"})
_MEDIA_EST_TOKENS = 258
_MEDIA_KEYS = ("inlineData", "inline_data", "fileData", "file_data")
_STRUCT_KEYS = (
    "functionCall",
    "function_call",
    "functionResponse",
    "function_response",
    "executableCode",
    "executable_code",
    "codeExecutionResult",
    "code_execution_result",
)


class FirstTokenTimeoutError(HTTPException):
    """Raised when upstream never starts thinking within the first-token timeout."""

    first_token_timeout = True

    def __init__(
        self,
        detail: str | None = None,
        *,
        attempts: int | None = None,
    ) -> None:
        if detail is None:
            if attempts is not None and attempts != 3:
                detail = (
                    f"连续 {attempts} 次上游排队均未开始思考，已主动取消等待。"
                    "当前该模型节点较拥挤，建议稍等片刻重试，或先切换低思考档位 / 其他模型。"
                )
            else:
                detail = DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL
        self.attempts = attempts
        super().__init__(status_code=504, detail=detail)


class Limits(NamedTuple):
    first: float
    idle: float
    total: float
    post_first_buffered: float | None = None


# (完整输出, 低思考)，单位为秒。未指明思考档位时使用较宽松的预算。
LIMITS = {
    (False, True): Limits(600, 240, 1500),
    (False, False): Limits(720, 300, 1800),
    (True, True): Limits(600, 240, 1500),
    (True, False): Limits(720, 300, 1800),
}


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw.strip())
    except ValueError:
        return default
    return val if (math.isfinite(val) and val > 0) else default


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = int(raw.strip())
    except ValueError:
        return default
    return val if val > 0 else default


def _get_field(obj: object, *names: str) -> object:
    if isinstance(obj, dict):
        for name in names:
            if name in obj:
                return obj[name]
        return None
    for name in names:
        if hasattr(obj, name):
            return getattr(obj, name)
    return None


def _count_string_bytes(value: object) -> int:
    total = 0
    stack: list[object] = [value]
    while stack:
        item = stack.pop()
        if isinstance(item, str):
            total += len(item.encode("utf-8", errors="ignore"))
        elif isinstance(item, dict):
            stack.extend(item.values())
        elif isinstance(item, (list, tuple)):
            stack.extend(item)
        elif hasattr(item, "model_dump"):
            stack.append(item.model_dump(exclude_none=True))
    return total


def _estimate_content_parts(raw_contents: object) -> tuple[int, int]:
    if raw_contents is None:
        return 0, 0
    items = raw_contents if isinstance(raw_contents, (list, tuple)) else [raw_contents]
    text_bytes = 0
    media_tokens = 0
    for content in items:
        parts = _get_field(content, "parts")
        if not isinstance(parts, (list, tuple)):
            continue
        for part in parts:
            text = _get_field(part, "text")
            if isinstance(text, str):
                text_bytes += len(text.encode("utf-8", errors="ignore"))
            for key in _MEDIA_KEYS:
                if _get_field(part, key):
                    media_tokens += _MEDIA_EST_TOKENS
            for key in _STRUCT_KEYS:
                val = _get_field(part, key)
                if val is not None:
                    text_bytes += _count_string_bytes(val)
    return text_bytes, media_tokens


def estimate_request_tokens(req) -> int:
    """Estimate input tokens from request structure without logging any content."""
    if req is None:
        return 0
    text_bytes = 0
    media_tokens = 0
    for key_pair in (
        ("contents",),
        ("systemInstruction", "system_instruction"),
    ):
        tb, mt = _estimate_content_parts(_get_field(req, *key_pair))
        text_bytes += tb
        media_tokens += mt
    tools = _get_field(req, "tools")
    if tools:
        text_bytes += _count_string_bytes(tools)
    if text_bytes == 0 and media_tokens == 0:
        return 0
    return max(1, (text_bytes + 3) // 4 + media_tokens)


def _is_low_thinking(req) -> bool:
    config = req.generationConfig
    thinking = config.thinkingConfig if config else None
    level = None
    if isinstance(thinking, dict):
        level = thinking.get("thinkingLevel") or thinking.get("thinking_level")
    level = level or (config.reasoningEffort if config else None) or req.reasoningEffort
    return str(level).lower() == "low"


def _tiered_first_timeout(model: str, req) -> float | None:
    bare = model.strip().lower().removeprefix("models/")
    if bare in _FAST_MODELS or "flash" in bare or "lite" in bare:
        return _env_float("FAMILY_FIRST_TIMEOUT_FAST_S", _DEFAULT_FIRST_TIMEOUT_FAST_S)
    threshold = _env_int(
        "FAMILY_LONG_CONTEXT_TOKEN_THRESHOLD", _DEFAULT_LONG_CONTEXT_TOKEN_THRESHOLD
    )
    if "neon" in bare:
        if estimate_request_tokens(req) >= threshold:
            return _env_float(
                "FAMILY_FIRST_TIMEOUT_NEON_LONG_S", _DEFAULT_FIRST_TIMEOUT_NEON_LONG_S
            )
        return _env_float("FAMILY_FIRST_TIMEOUT_NEON_S", _DEFAULT_FIRST_TIMEOUT_NEON_S)
    if "carbon" in bare:
        if estimate_request_tokens(req) >= threshold:
            return _env_float(
                "FAMILY_FIRST_TIMEOUT_CARBON_LONG_S",
                _DEFAULT_FIRST_TIMEOUT_CARBON_LONG_S,
            )
        return _env_float(
            "FAMILY_FIRST_TIMEOUT_CARBON_S", _DEFAULT_FIRST_TIMEOUT_CARBON_S
        )
    return None


def limits_for(req, model: str | None = None) -> Limits:
    is_low = _is_low_thinking(req)
    base = LIMITS[bool(req.familyComplete), is_low]
    if not model or not model.strip():
        return base
    first = _tiered_first_timeout(model, req)
    if first is None:
        first = base.first
    post_first_buffered = (
        POST_FIRST_BUFFERED_LOW_S if is_low else POST_FIRST_BUFFERED_DEFAULT_S
    )
    return Limits(
        first=first,
        idle=base.idle,
        total=base.total,
        post_first_buffered=post_first_buffered,
    )


class RequestGuard:
    def __init__(self, limits: Limits, *, stream: bool, buffered: bool = False):
        self.limits = limits
        self.stream = stream
        self.buffered = buffered
        self.clock = asyncio.get_running_loop().time
        self.start = self.clock()
        self.end = self.start + limits.total
        self.next_event = self.start + limits.first
        self.seen = False
        self.counts = (0, 0)
        self.timer: asyncio.Timeout | None = None

    def progress(self) -> None:
        now = self.clock()
        if now >= min(self.next_event, self.end):
            return
        self.seen = True
        # 非流式整轮交付，以及完整输出（wrap / buffer）整轮缓冲交付，均需保留较长等待预算，
        # 避免已开始思考后因整轮缓冲暂未 emit 而被首包短超时误杀。
        wait = (
            self.limits.idle
            if (self.stream and not self.buffered)
            else (self.limits.post_first_buffered or self.limits.first)
        )
        self.next_event = now + wait
        if self.timer and not self.timer.expired():
            self.timer.reschedule(min(self.end, self.next_event))

    def extend_for_backoff(self, delay: float) -> bool:
        """Keep an active watch alive through silent retry sleep without faking progress."""
        now = self.clock()
        if self.seen or now >= self.end or (self.timer is not None and self.timer.expired()):
            return False
        target = min(self.end, max(self.next_event, now + max(0.0, delay) + 5.0))
        self.next_event = target
        if self.timer is not None:
            self.timer.reschedule(min(self.end, target))
        return True

    def reset_first_deadline(self) -> bool:
        """Reset first-event deadline after an authorized retry, keeping original end."""
        now = self.clock()
        if self.seen or now >= self.end or (self.timer is not None and self.timer.expired()):
            return False
        self.next_event = min(self.end, now + self.limits.first)
        self.counts = (0, 0)
        if self.timer is not None:
            self.timer.reschedule(min(self.end, self.next_event))
        return True

    def reset_round_deadline(self) -> bool:
        """Reset wait budget for a continuation round without clearing seen or extending end."""
        now = self.clock()
        if now >= self.end or (self.timer is not None and self.timer.expired()):
            return False
        round_wait = max(
            self.limits.first,
            self.limits.idle,
            self.limits.post_first_buffered or 0.0,
        )
        self.next_event = min(self.end, now + round_wait)
        self.counts = (0, 0)
        if self.timer is not None:
            self.timer.reschedule(min(self.end, self.next_event))
        return True

    def observe(self, events, usage) -> None:
        advanced = any(
            kind
            in (
                "body",
                "thinking",
                "tool_calls",
                "images",
                "reasoning_images",
                "candidate_part",
            )
            and value
            for kind, value in events
        )
        if usage:
            details = usage.get("completion_tokens_details") or {}
            counts = (
                usage.get("completion_tokens") or 0,
                details.get("reasoning_tokens") or 0,
            )
            if counts[0] > self.counts[0] or counts[1] > self.counts[1]:
                advanced = True
                self.counts = (
                    max(counts[0], self.counts[0]),
                    max(counts[1], self.counts[1]),
                )
        if advanced:
            self.progress()

    def error(self) -> HTTPException:
        if self.end <= self.next_event:
            reason, message = (
                "total",
                "本次生成已达到总时长上限，已停止。建议缩短输出长度。",
            )
            err: HTTPException = HTTPException(504, message)
        elif self.seen:
            reason, message = "idle", "模型长时间没有新的生成进展，已停止本次请求。"
            err = HTTPException(504, message)
        else:
            reason = "first"
            err = FirstTokenTimeoutError()
        logger.warning(
            "family_timeout reason=%s elapsed=%.1f", reason, self.clock() - self.start
        )
        return err

    @asynccontextmanager
    async def watch(self):
        # 仅在等待上游时挂定时器，不跨越向客户端发送数据的 yield。
        deadline = min(self.end, self.next_event)
        if self.clock() >= deadline:
            raise self.error()
        token = current_guard.set(self)
        timer = asyncio.timeout_at(deadline)
        self.timer = timer
        try:
            async with timer:
                yield
            if timer.expired():
                raise self.error()
        except TimeoutError as exc:
            if not timer.expired():
                raise
            raise self.error() from exc
        finally:
            self.timer = None
            current_guard.reset(token)


current_guard: ContextVar[RequestGuard | None] = ContextVar(
    "family_guard", default=None
)
