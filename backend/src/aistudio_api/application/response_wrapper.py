"""Opt-in, request-local complete delivery for text and existing MCP tools."""

from __future__ import annotations

import json
import logging
import time
from collections.abc import AsyncGenerator, AsyncIterator
from typing import Literal

from fastapi import HTTPException

from aistudio_api.api.schemas import (
    GeminiContent,
    GeminiGenerateContentRequest,
    GeminiPart,
    GeminiTool,
)
from aistudio_api.domain.models import CandidatePart
from aistudio_api.family.usage import current_usage
from aistudio_api.infrastructure.gateway.wire_parser import (
    _parse_finish_reason_value,
    is_terminal_wire_finish_reason,
)

Mode = Literal["native", "buffer", "wrap"]
logger = logging.getLogger(__name__)
CHAT_MODELS = {
    "gemini-helium",
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
}
TOOL = "emit_complete_response"
MAX_BYTES = 4 * 1024 * 1024
CHUNK = 8192
UPSTREAM_ROUND_LIMIT_SECONDS = 550.0
TEXT_FINISH = ("1", "STOP", "2", "MAX_TOKENS")
FINISH_ERRORS = {
    3: "上游触发安全限制",
    4: "上游触发引用限制",
    5: "上游因其他原因终止生成",
    6: "上游不支持该语言",
    7: "上游触发屏蔽列表限制",
    8: "上游模型因内容安全限制终止了本次请求",
    9: "上游触发敏感个人信息保护",
    10: "上游返回的工具调用格式无效",
    11: "上游触发图片安全限制",
    12: "上游返回了非预期工具调用",
    13: "上游工具调用次数过多",
    14: "上游因内容限制停止图片生成",
    15: "上游因其他原因停止图片生成",
    16: "上游未生成图片",
    17: "上游触发图片引用限制",
    18: "上游报告缺少思考签名",
}


class DeliveryError(HTTPException):
    def __init__(self, message: str, result: str = "invalid_output"):
        if usage := current_usage.get():
            usage.delivery = result
        super().__init__(502, detail=message)


def check_finish(
    reason: object,
    *,
    thinking_only: bool = False,
    elapsed_seconds: float | None = None,
) -> None:
    if is_terminal_wire_finish_reason(reason):
        number = _parse_finish_reason_value(reason)
        if number in (1, 2):
            return
        if number in FINISH_ERRORS:
            raise DeliveryError(
                f"{FINISH_ERRORS[number]}（结束码 {number}）。", "upstream_finish"
            )
    if reason in (None, 0, "0", ""):
        if (
            thinking_only
            and elapsed_seconds is not None
            and elapsed_seconds >= UPSTREAM_ROUND_LIMIT_SECONDS
        ):
            raise DeliveryError(
                "上游单轮连接达到约 10 分钟上限时模型仍在思考未输出正文，已被上游中断。建议缩短上下文、改用低思考档位或关闭完整输出后重试。",
                "missing_finish",
            )
        raise DeliveryError("上游响应中断，缺少结束标记，请稍后重试。", "missing_finish")
    code = str(reason) if type(reason) is int else "未知"
    raise DeliveryError(f"上游结束状态未识别（{code}），请检查响应。", "unknown_finish")


def mark_result(reason: object) -> None:
    if usage := current_usage.get():
        code = str(reason).upper()
        usage.delivery = (
            "valid_output" if code in ("1", "STOP")
            else "length" if code in TEXT_FINISH else "upstream_finish"
        )


def _normalize_tail(req: GeminiGenerateContentRequest) -> GeminiGenerateContentRequest:
    """Only repair a trailing model turn. Never manufacture a tool result."""
    turns = req.contents
    end = len(turns)
    # A client may split a function call and its trailing text across model turns.
    for turn in reversed(turns):
        if (turn.role or "").lower() not in ("model", "assistant"):
            break
        if any(p.functionCall is not None for p in turn.parts):
            logger.info("family_tail=pending_tool")
            raise HTTPException(
                400, detail="工具调用尚未完成，请先回传工具结果再继续。"
            )
    while end and (turns[end - 1].role or "").lower() in ("model", "assistant"):
        parts = turns[end - 1].parts
        if any(
            any(
                getattr(p, field) is not None
                for field in p.model_fields_set - {"text", "thought", "thoughtSignature"}
            )
            for p in parts
        ):
            logger.info("family_tail=unsupported")
            raise HTTPException(
                400, detail="末条助手消息含非纯文本内容，请补充一条用户消息。"
            )
        visible_parts = [
            p for p in parts if not p.thought and p.text is not None and p.text.strip()
        ]
        if visible_parts:
            has_thought_meta = any(
                p.thought or p.thoughtSignature is not None for p in parts
            )
            if has_thought_meta:
                cleaned = turns[end - 1].model_copy(
                    update={"parts": [GeminiPart(text=p.text) for p in visible_parts]}
                )
                base_turns = [*turns[: end - 1], cleaned]
            else:
                base_turns = turns[:end]
            prompt = GeminiContent(
                role="user",
                parts=[
                    GeminiPart(
                        text="请沿用原文语言和格式，从上一条回复末尾继续，不要重复已有内容。"
                    )
                ],
            )
            logger.info("family_tail=continue_text")
            return req.model_copy(update={"contents": [*base_turns, prompt]})
        if any(
            p.thought or p.thoughtSignature is not None or p.text is None
            for p in parts
        ):
            logger.info("family_tail=unsupported")
            raise HTTPException(
                400, detail="末条助手消息含非纯文本内容，请补充一条用户消息。"
            )
        end -= 1
    if end == len(turns):
        return req
    if not end or (turns[end - 1].role or "user").lower() not in (
        "user",
        "tool",
        "function",
    ):
        logger.info("family_tail=missing_user")
        raise HTTPException(
            400, detail="移除空白助手消息后缺少用户输入，请发送一条消息。"
        )
    logger.info("family_tail=drop_empty")
    return req.model_copy(update={"contents": turns[:end]})


def _check_tool_turn_order(req: GeminiGenerateContentRequest) -> None:
    """Reject out-of-order mid-history function calls with an actionable notice."""
    for idx in range(1, len(req.contents)):
        turn = req.contents[idx]
        if any(p.functionCall is not None for p in turn.parts):
            prev_role = (req.contents[idx - 1].role or "user").lower()
            if prev_role in ("model", "assistant"):
                logger.info("family_tail=tool_order")
                raise HTTPException(
                    400,
                    detail="对话历史中的工具调用顺序异常（工具调用必须紧跟在用户消息或工具结果之后），请删除异常的工具消息楼层或新开对话再试。",
                )


def _normalize_thinking(
    req: GeminiGenerateContentRequest, bare_model: str
) -> GeminiGenerateContentRequest:
    """Map unsupported gemini-3.8-flash MINIMAL thinking level to true 0-thinking off."""
    if bare_model != "gemini-3.8-flash":
        return req
    cfg = req.generationConfig
    if not cfg or not isinstance(cfg.thinkingConfig, dict):
        return req
    has_minimal = False
    for key in ("thinkingLevel", "thinking_level", "level"):
        val = cfg.thinkingConfig.get(key)
        if isinstance(val, str) and val.strip().upper() == "MINIMAL":
            has_minimal = True
            break
    if not has_minimal:
        return req
    updated_tc = dict(cfg.thinkingConfig)
    for k in ("thinkingLevel", "thinking_level", "level", "thinking_budget", "budget"):
        updated_tc.pop(k, None)
    updated_tc["mode"] = 0
    updated_tc["thinkingBudget"] = 0
    logger.info("family_thinking=flash_minimal_to_off")
    return req.model_copy(
        update={
            "generationConfig": cfg.model_copy(update={"thinkingConfig": updated_tc})
        }
    )


def prepare(
    req: GeminiGenerateContentRequest, model: str
) -> tuple[GeminiGenerateContentRequest, Mode]:
    cfg = req.generationConfig

    def select(mode: Mode, reason: str) -> Mode:
        if usage := current_usage.get():
            cap = cfg.maxOutputTokens if cfg else None
            usage.route = (
                mode, reason, bool(req.tools or req.toolConfig),
                bool(cfg and (cfg.responseSchema is not None or cfg.responseMimeType == "application/json")),
                bool(cfg and cfg.stopSequences),
                cap if cap and cap < 2**63 else None,
            )
        return mode

    bare_model = model.removeprefix("models/")
    supported = bare_model in CHAT_MODELS
    if supported:
        req = _normalize_tail(req)
        _check_tool_turn_order(req)
        req = _normalize_thinking(req, bare_model)
        cfg = req.generationConfig
    if not req.familyComplete:
        return req, select("native", "disabled")
    if not supported:
        return req, select("native", "model")
    if cfg and (
        cfg.responseSchema is not None
        or cfg.responseMimeType not in (None, "text/plain")
        or cfg.responseModalities not in (None, [], ["TEXT"])
        or cfg.imageConfig is not None
        or cfg.speechConfig is not None
        or cfg.videoConfig is not None
    ):
        return req, select("native", "output_config")
    if any(
        p.inlineData or p.fileData or p.videoMetadata or p.speechMetadata
        for c in req.contents
        for p in c.parts
    ):
        return req, select("native", "media_input")
    if req.tools or req.toolConfig or req.cachedContent:
        return req, select("buffer", "tools" if req.tools or req.toolConfig else "cache")
    if any(
        p.text is None or p.functionCall or p.functionResponse
        for c in req.contents
        for p in c.parts
    ):
        return req, select("native", "history")
    tool = GeminiTool(
        functionDeclarations=[
            {
                "name": TOOL,
                "description": "Deliver the complete final answer as text, preserving its exact formatting.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"display_stream": {"type": "STRING"}},
                    "required": ["display_stream"],
                },
            }
        ]
    )
    return req.model_copy(
        update={
            "tools": [tool],
            "toolConfig": {
                "functionCallingConfig": {"mode": "ANY", "allowedFunctionNames": [TOOL]}
            },
        }
    ), select("wrap", "text")


class Buffer:
    def __init__(self):
        self.size = 0
        self.plain: list[str] = []
        self.wrapped: list[str] = []
        self.fragments: list[str] = []
        self.calls: dict[str, str] = {}

    def charge(self, text: str) -> None:
        self.size += len(text.encode("utf-8"))
        if self.size > MAX_BYTES:
            raise DeliveryError("完整输出超过缓冲上限，请缩短输出。")

    def call(self, call: object) -> None:
        if not isinstance(call, dict) or call.get("name") != TOOL:
            raise DeliveryError("收到意外的工具响应。")
        args = call.get("args", call.get("arguments"))
        if isinstance(args, str):
            self.charge(args)
            self.fragments.append(args)
            if not args.rstrip().endswith("}"):
                return
            try:
                args = json.loads("".join(self.fragments))
            except ValueError:
                return
            self.fragments.clear()
        elif self.fragments:
            raise DeliveryError("工具参数片段不完整。")
        elif isinstance(args, dict) and isinstance(args.get("display_stream"), str):
            self.charge(args["display_stream"])
        text = args.get("display_stream") if isinstance(args, dict) else None
        if not isinstance(text, str):
            raise DeliveryError("工具响应缺少正文。")
        ident = call.get("call_id") or call.get("id")
        if isinstance(ident, str) and ident:
            if ident in self.calls:
                if self.calls[ident] != text:
                    raise DeliveryError("同一工具调用出现冲突内容。")
                return
            self.calls[ident] = text
        self.wrapped.append(text)

    def finish(
        self,
        reason: object,
        *,
        valid_tool: bool = False,
        thinking_only: bool = False,
        elapsed_seconds: float | None = None,
    ) -> str:
        check_finish(
            reason,
            thinking_only=thinking_only,
            elapsed_seconds=elapsed_seconds,
        )
        if str(reason).upper() not in TEXT_FINISH:
            return ""
        if self.fragments and str(reason).upper() in ("1", "STOP"):
            raise DeliveryError("工具参数在结束前被截断。")
        text = "".join(self.wrapped)
        if not text.strip():
            text = "".join(self.plain)
        if not text.strip() and not valid_tool:
            if str(reason).upper() in ("2", "MAX_TOKENS"):
                raise DeliveryError(
                    "已达到输出长度上限，未获得正文或完整工具调用。请提高最大输出或降低思考强度。",
                    "empty_output",
                )
            raise DeliveryError("上游结束时没有正文或有效工具调用。", "empty_output")
        return text


def complete_parts(
    parts: list[CandidatePart], reason: object, mode: Mode
) -> list[CandidatePart]:
    buf = Buffer()
    tool = False
    saw_thinking = any(p.kind == "thinking" and bool(p.text) for p in parts)
    has_output = any(
        (p.kind == "text" and p.text.strip())
        or (p.kind == "function_call" and p.payload)
        or p.kind
        not in (
            "text",
            "function_call",
            "thinking",
            "standalone_signature",
            "reasoning_image",
        )
        for p in parts
    )
    elapsed_seconds: float | None = None
    if usage := current_usage.get():
        started_ns = getattr(usage, "attempt_started_ns", None)
        if isinstance(started_ns, int) and started_ns > 0:
            elapsed_seconds = (time.time_ns() - started_ns) / 1e9
    thinking_only = saw_thinking and not has_output
    check_finish(
        reason,
        thinking_only=thinking_only,
        elapsed_seconds=elapsed_seconds,
    )
    if mode == "native":
        buf.finish(
            reason,
            valid_tool=has_output,
            thinking_only=thinking_only,
            elapsed_seconds=elapsed_seconds,
        )
        return parts
    if str(reason).upper() not in TEXT_FINISH:
        return []
    for part in parts:
        if part.kind == "text":
            buf.charge(part.text)
            buf.plain.append(part.text)
        elif part.kind == "function_call":
            if mode == "wrap":
                buf.call(part.payload)
            else:
                tool = True
        elif part.kind not in ("thinking", "reasoning_image", "standalone_signature") and mode == "buffer":
            return parts
    text = buf.finish(
        reason,
        valid_tool=tool,
        thinking_only=thinking_only,
        elapsed_seconds=elapsed_seconds,
    )
    if mode == "buffer":
        return parts
    return [CandidatePart(kind="text", text=text, has_text=True)] if text else []


async def complete_events(
    events: AsyncIterator[tuple[str, object]], mode: Mode
) -> AsyncGenerator[tuple[str, object]]:
    started = time.monotonic()
    if mode == "native":
        valid = finished = saw_thinking = False
        async for kind, value in events:
            if kind == "finish_reason":
                Buffer().finish(
                    value,
                    valid_tool=valid,
                    thinking_only=saw_thinking and not valid,
                    elapsed_seconds=time.monotonic() - started,
                )
                finished = True
            elif kind == "thinking" and bool(value):
                saw_thinking = True
            elif (kind == "body" and isinstance(value, str) and value.strip()) or (
                kind in ("tool_calls", "images", "candidate_part") and value
            ):
                valid = True
            elif kind == "done" and not finished:
                check_finish(
                    None,
                    thinking_only=saw_thinking and not valid,
                    elapsed_seconds=time.monotonic() - started,
                )
            yield kind, value
        if not finished:
            check_finish(
                None,
                thinking_only=saw_thinking and not valid,
                elapsed_seconds=time.monotonic() - started,
            )
        return
    buf = Buffer()
    pending = []
    finish = usage = None
    tool = saw_thinking = False
    count = 0
    async for kind, value in events:
        count += 1
        if count > 131072:
            raise DeliveryError("完整输出分块数量超出上限。")
        if kind == "finish_reason":
            finish = value
        elif kind == "usage":
            usage = value
        elif kind == "response_id":
            yield kind, value
        elif kind == "done":
            continue
        elif kind == "thinking":
            if bool(value):
                saw_thinking = True
            if mode == "buffer":
                if isinstance(value, str):
                    buf.charge(value)
                pending.append((kind, value))
        elif kind == "body" and isinstance(value, str):
            buf.charge(value)
            buf.plain.append(value)
            if mode == "buffer":
                pending.append((kind, value))
        elif mode == "buffer":
            if isinstance(value, str):
                buf.charge(value)
            elif isinstance(value, list):
                buf.charge(json.dumps(value, ensure_ascii=False, default=str))
            tool |= bool(value) and kind in (
                "tool_calls",
                "images",
                "candidate_part",
            )
            pending.append((kind, value))
        elif kind == "tool_calls" and isinstance(value, list):
            for call in value:
                buf.call(call)
        elif kind not in ("thinking", "thought_signature"):
            raise DeliveryError("完整输出收到非文本事件。")
    has_output = bool(buf.wrapped or any(t.strip() for t in buf.plain) or tool)
    text = buf.finish(
        finish,
        valid_tool=tool,
        thinking_only=saw_thinking and not has_output,
        elapsed_seconds=time.monotonic() - started,
    )
    if mode == "buffer" and str(finish).upper() in TEXT_FINISH:
        for event_type, payload in pending:
            if (
                event_type == "body"
                and isinstance(payload, str)
                and len(payload) > CHUNK
            ):
                for i in range(0, len(payload), CHUNK):
                    yield "body", payload[i : i + CHUNK]
            else:
                yield event_type, payload
    else:
        for i in range(0, len(text), CHUNK):
            yield "body", text[i : i + CHUNK]
    yield "finish_reason", finish
    if usage is not None:
        yield "usage", usage
