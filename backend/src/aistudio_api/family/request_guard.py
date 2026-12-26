"""家庭组生成请求共用的时限。只记录时间和计数，不保存生成内容。"""

import asyncio
import logging
from contextlib import asynccontextmanager
from contextvars import ContextVar
from typing import NamedTuple

from fastapi import HTTPException

logger = logging.getLogger("family.guard")


class Limits(NamedTuple):
    first: float
    idle: float
    total: float


# (完整输出, 低思考)，单位为秒。未指明思考档位时使用较宽松的预算。
LIMITS = {
    (False, True): Limits(600, 240, 1500),
    (False, False): Limits(720, 300, 1800),
    (True, True): Limits(600, 240, 1500),
    (True, False): Limits(720, 300, 1800),
}


def limits_for(req) -> Limits:
    config = req.generationConfig
    thinking = config.thinkingConfig if config else None
    level = None
    if isinstance(thinking, dict):
        level = thinking.get("thinkingLevel") or thinking.get("thinking_level")
    level = level or (config.reasoningEffort if config else None) or req.reasoningEffort
    return LIMITS[bool(req.familyComplete), str(level).lower() == "low"]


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
        # 非流式整轮交付，以及完整输出（wrap / buffer）整轮缓冲交付，均需保留完整的首包等待预算。
        wait = (
            self.limits.idle
            if (self.stream and not self.buffered)
            else self.limits.first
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
        self.next_event = min(self.end, now + self.limits.first)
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
        elif self.seen:
            reason, message = "idle", "模型长时间没有新的生成进展，已停止本次请求。"
        else:
            reason, message = "first", "等待模型有效响应超时，已停止本次请求。"
        logger.warning(
            "family_timeout reason=%s elapsed=%.1f", reason, self.clock() - self.start
        )
        return HTTPException(504, message)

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
