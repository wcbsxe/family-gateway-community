"""Integration tests for Module 1 (first-token timeout & 2x redraw) and Module 2 (auto-continue)."""

from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from types import SimpleNamespace

import pytest
from aistudio_api.api.schemas import GeminiGenerateContentRequest
from aistudio_api.api.state import runtime_state
from aistudio_api.application import api_service_gemini as api
from aistudio_api.application import response_wrapper as wrapper
from aistudio_api.domain.errors import TransportError
from aistudio_api.family.bindings import Bindings
from aistudio_api.family.database import open_database
from aistudio_api.family.prefs import set_group_prefs
from aistudio_api.family.request_guard import (
    DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL,
    Limits,
    RequestGuard,
    current_guard,
    limits_for,
)
from aistudio_api.family.sessions import Route
from aistudio_api.family.sessions import current as family_route
from aistudio_api.family.usage import Usage, current_usage
from aistudio_api.infrastructure.gateway.client import PreparedRequest
from aistudio_api.infrastructure.gateway.session import SessionContext

MODEL = "gemini-4-neon"
SECRET_TEXT = "SYNTHETIC_CHAT_MARKER_ALPHA_987654"
LONG_PART_A = (
    f"{SECRET_TEXT} — 第一段合成正文内容。"
    "这里是一段用于验证中途中止后内存续写能力的较长文本，确保字符数明显超过一百字的最小阈值要求。"
    "为了确保测试在任何语言字符统计下都远超阈值，我们再补充一段合成的描述文字与细节说明。"
    "尾句锚点在这里结束。"
)
LONG_PART_B_OVERLAP = "尾句锚点在这里结束。这是第二段无缝续写的新内容，用于确认重复前缀会被自动裁掉。"
LONG_PART_B_NO_OVERLAP = "这是第二轮继续生成的合成正文内容，仍然保持纯粹文本输出。"
LONG_PART_C = "这是第三轮继续生成的合成正文内容，用来测试续写上限后的优雅降级提示。"


def _make_req(
    text: str = "请写一段合成测试故事",
    *,
    complete: bool = False,
    thinking_level: str = "HIGH",
) -> GeminiGenerateContentRequest:
    return GeminiGenerateContentRequest.model_validate(
        {
            "contents": [{"role": "user", "parts": [{"text": text}]}],
            "familyComplete": complete,
            "generationConfig": {"thinkingConfig": {"thinkingLevel": thinking_level}},
        }
    )


def _setup_family_env(
    tmp_path: Path,
    *,
    retry_enabled: bool = True,
    first_token_redraw_enabled: bool = True,
    auto_continue_enabled: bool = True,
    member_auto_continue_enabled: bool | None = None,
):
    from aistudio_api.family.prefs import set_member_prefs

    db_path = tmp_path / "family.db"
    db = open_database(db_path)
    bindings = Bindings(db_path)
    bindings.bind(1, 2, "acc_synth", shared=False)
    bindings.pause(1, False)
    set_group_prefs(
        db,
        retry_enabled=retry_enabled,
        inject_enabled=False,
        first_token_redraw_enabled=first_token_redraw_enabled,
        auto_continue_enabled=auto_continue_enabled,
    )
    if member_auto_continue_enabled is None:
        member_auto_continue_enabled = auto_continue_enabled
    set_member_prefs(
        db,
        2,
        retry_mode="off",
        inject_enabled=False,
        inject_position="user_tail",
        inject_text="",
        inject_skip_non_stream=True,
        first_token_redraw_enabled=True,
        auto_continue_enabled=member_auto_continue_enabled,
    )
    version, slot, member, account = db.execute(
        "SELECT version, slot, member, account FROM bindings WHERE ended_ns IS NULL"
    ).fetchone()
    ctx = SessionContext(
        auth_user="0",
        tier="Pro",
        cookies={"SID": "synth"},
        cookie_id="cid1",
    )
    route = Route(
        binding=SimpleNamespace(
            version=version,
            slot=slot,
            member=member,
            account=account,
        ),
        client=SimpleNamespace(),
        ctx=ctx,
    )
    usage = Usage(db, version)
    return db, route, usage, ctx


def _parse_sse_events(chunks: list[str]) -> list[dict]:
    events: list[dict] = []
    for chunk in chunks:
        if not chunk.startswith("data: "):
            continue
        raw = chunk[6:].strip()
        if not raw or raw == "[DONE]":
            continue
        events.append(json.loads(raw))
    return events


def _collect_text(events: list[dict]) -> str:
    parts: list[str] = []
    for ev in events:
        for cand in ev.get("candidates") or []:
            content = cand.get("content") or {}
            for part in content.get("parts") or []:
                if not part.get("thought") and isinstance(part.get("text"), str):
                    parts.append(part["text"])
    return "".join(parts)


async def _collect_stream_response(resp) -> tuple[int, list[str], dict | None]:
    sent: list[dict] = []

    async def send(msg: dict) -> None:
        sent.append(msg)

    await resp.stream_response(send)
    start = next(m for m in sent if m["type"] == "http.response.start")
    status = start["status"]
    body_bytes = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    text = body_bytes.decode("utf-8")
    if status != 200:
        return status, [text], json.loads(text)
    chunks = [line + "\n\n" for line in text.split("\n\n") if line.strip()]
    return status, chunks, None


def _patch_runtime(monkeypatch, ctx: SessionContext, captured_reqs: list[GeminiGenerateContentRequest]):
    async def fake_ensure(_attempt: int, model: str | None = None):
        return ctx

    async def fake_prepare(client, normalized, prev_prepared, *, force_recreate_signer=False, ctx=None):
        return PreparedRequest(
            body="[]",
            url="https://example.invalid/GenerateContent",
            headers={},
            ctx=ctx,
        )

    orig_normalize = api.normalize_gemini_request

    def spy_normalize(req, model_path):
        captured_reqs.append(req)
        return orig_normalize(req, model_path)

    monkeypatch.setattr(api, "ensure_active_account", fake_ensure)
    monkeypatch.setattr(api, "prepare_content_request", fake_prepare)
    monkeypatch.setattr(api, "normalize_gemini_request", spy_normalize)
    monkeypatch.setattr(api, "record_request_rotator_event", lambda *a, **kw: None)
    monkeypatch.setattr(api, "record_call_history", lambda *a, **kw: None)
    monkeypatch.setattr(runtime_state, "record", lambda *a, **kw: None)
    fake_account = SimpleNamespace(
        id="acc_synth",
        enabled=True,
        auth_user="0",
        tier="Pro",
        cookie_id="cid1",
    )
    fake_account_service = SimpleNamespace(
        get_account=lambda aid: fake_account if aid == "acc_synth" else None,
        is_cookie_generation_current=lambda aid, cid: aid == "acc_synth" and cid == "cid1",
    )
    monkeypatch.setattr(runtime_state, "account_service", fake_account_service)


def _patch_fast_sleep(monkeypatch) -> list[float]:
    sleeps: list[float] = []
    real_sleep = asyncio.sleep

    async def fast_sleep(delay: float) -> None:
        if delay >= 1.0:
            sleeps.append(delay)
            await real_sleep(0)
            return
        await real_sleep(delay)

    monkeypatch.setattr(asyncio, "sleep", fast_sleep)
    return sleeps


def _outcomes(db, request_id: str) -> list[str]:
    rows = db.execute(
        "SELECT outcome FROM attempt_events WHERE request_id=? ORDER BY seq",
        (request_id,),
    ).fetchall()
    return [r[0] for r in rows]


@pytest.mark.asyncio
async def test_first_token_timeout_redraws_twice_then_succeeds(tmp_path: Path, monkeypatch, caplog):
    caplog.set_level(logging.DEBUG)
    db, route, usage, ctx = _setup_family_env(tmp_path, retry_enabled=True)
    sleeps = _patch_fast_sleep(monkeypatch)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    attempt_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal attempt_idx
            attempt_idx += 1
            usage.round = 1
            usage.dispatch()
            if attempt_idx <= 2:
                # Stuck zero-thinking upstream past short first-token limit
                await asyncio.Event().wait()
            yield ("body", f"{SECRET_TEXT} 第三次成功输出")
            yield ("finish_reason", 1)
            yield ("usage", {"prompt_tokens": 10, "completion_tokens": 8, "total_tokens": 18})
            yield ("done", None)

    monkeypatch.setattr(
        api,
        "limits_for",
        lambda req, model=None: Limits(0.05, 1.0, 30.0, post_first_buffered=2.0),
    )

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(), FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert err is None
    assert status == 200
    assert attempt_idx == 3
    assert sleeps == [2.0, 3.0]
    events = _parse_sse_events(chunks)
    assert "第三次成功输出" in _collect_text(events)
    assert events[-1]["candidates"][0]["finishReason"] == "STOP"
    # Verify attempt 1 & 2 recorded outcome="first_token_timeout"
    # Note: usage.close() runs against closed db if queried after close, so re-open read-only
    db2 = open_database(tmp_path / "family.db")
    try:
        assert _outcomes(db2, usage.id)[:2] == ["first_token_timeout", "first_token_timeout"]
    finally:
        db2.close()
    assert SECRET_TEXT not in caplog.text


@pytest.mark.asyncio
async def test_first_token_timeout_exhausted_returns_504_chinese(tmp_path: Path, monkeypatch, caplog):
    caplog.set_level(logging.DEBUG)
    db, route, usage, ctx = _setup_family_env(tmp_path, retry_enabled=True)
    sleeps = _patch_fast_sleep(monkeypatch)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    attempt_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal attempt_idx
            attempt_idx += 1
            usage.round = 1
            usage.dispatch()
            await asyncio.Event().wait()
            yield ("body", "never")  # pragma: no cover

    monkeypatch.setattr(
        api,
        "limits_for",
        lambda req, model=None: Limits(0.05, 1.0, 30.0, post_first_buffered=2.0),
    )

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(), FakeClient(), stream=True
        )
        status, _, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert status == 504
    assert err is not None
    assert attempt_idx == 3
    assert sleeps == [2.0, 3.0]
    assert "连续 3 次上游排队均未开始思考" in err["error"]["message"]
    assert err["error"]["message"] == DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL
    db2 = open_database(tmp_path / "family.db")
    try:
        assert _outcomes(db2, usage.id) == [
            "first_token_timeout",
            "first_token_timeout",
            "first_token_timeout",
        ]
    finally:
        db2.close()


@pytest.mark.asyncio
async def test_first_token_timeout_no_redraw_when_group_retry_disabled(tmp_path: Path, monkeypatch):
    # Legacy retry_enabled=False MUST NOT disable first_token_redraw_enabled=True
    db, route, usage, ctx = _setup_family_env(
        tmp_path, retry_enabled=False, first_token_redraw_enabled=True
    )
    sleeps = _patch_fast_sleep(monkeypatch)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    attempt_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal attempt_idx
            attempt_idx += 1
            usage.round = 1
            usage.dispatch()
            if attempt_idx == 1:
                await asyncio.Event().wait()
            yield ("body", "重试成功输出")
            yield ("finish_reason", 1)
            yield ("usage", {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15})
            yield ("done", None)

    monkeypatch.setattr(
        api,
        "limits_for",
        lambda req, model=None: Limits(0.05, 1.0, 30.0, post_first_buffered=2.0),
    )

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(), FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert err is None
    assert status == 200
    assert attempt_idx == 2
    assert sleeps == [2.0]
    assert "重试成功输出" in _collect_text(_parse_sse_events(chunks))


@pytest.mark.asyncio
async def test_wrap_mode_uses_post_first_buffered_budget_after_thinking():
    # Simulates 30s thinking start followed by 120s+ silent wait (> 120s first timeout)
    # using scaled real-time budget preserving exact ratio: first < silent_wait < post_first_buffered
    guard = RequestGuard(
        Limits(first=0.06, idle=0.05, total=2.0, post_first_buffered=0.40),
        stream=True,
        buffered=True,
    )
    async with guard.watch():
        await asyncio.sleep(0.02)
        guard.observe([("thinking", "reasoning started")], None)
        assert guard.seen is True
        await asyncio.sleep(0.12)  # 2x longer than first=0.06s, still well inside post_first_buffered=0.40s
        guard.observe([("body", "completed wrapped answer")], None)

    # Also verify real tiered limits for wrap/buffer have post_first_buffered >= 550s
    lim_neon = limits_for(_make_req(complete=True, thinking_level="HIGH"), model=MODEL)
    assert lim_neon.first == 120.0
    assert lim_neon.post_first_buffered == 600.0
    assert lim_neon.post_first_buffered > lim_neon.first


@pytest.mark.asyncio
async def test_native_mode_eof_autocontinues_at_low_with_overlap_trim_and_merged_usage(
    tmp_path: Path, monkeypatch, caplog
):
    caplog.set_level(logging.DEBUG)
    db, route, usage, ctx = _setup_family_env(tmp_path)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal call_idx
            call_idx += 1
            usage.round = 1
            usage.dispatch()
            if call_idx == 1:
                yield ("body", LONG_PART_A)
                yield ("usage", {"prompt_tokens": 100, "completion_tokens": 40, "total_tokens": 140})
                raise TransportError("stream ended before EOF")
            yield ("body", LONG_PART_B_OVERLAP)
            yield ("finish_reason", 1)
            yield ("usage", {"prompt_tokens": 160, "completion_tokens": 25, "total_tokens": 185})
            yield ("done", None)

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False, thinking_level="HIGH"), FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert err is None
    assert status == 200
    assert call_idx == 2
    assert len(captured_reqs) == 2
    cont_req = captured_reqs[1]
    assert cont_req.generationConfig is not None
    assert cont_req.generationConfig.thinkingConfig == {"thinkingLevel": "LOW"}
    assert cont_req.contents[-2].role == "model"
    assert cont_req.contents[-1].role == "user"
    assert cont_req.contents[-1].parts[0].text == wrapper.CONTINUATION_PROMPT

    events = _parse_sse_events(chunks)
    full_text = _collect_text(events)
    assert full_text == (
        LONG_PART_A + "这是第二段无缝续写的新内容，用于确认重复前缀会被自动裁掉。"
    )
    assert full_text.count("尾句锚点在这里结束。") == 1
    last_ev = events[-1]
    assert last_ev["candidates"][0]["finishReason"] == "STOP"
    assert last_ev["usageMetadata"]["promptTokenCount"] == 260
    assert last_ev["usageMetadata"]["candidatesTokenCount"] == 65
    assert usage.delivery == "valid_output"
    assert SECRET_TEXT not in caplog.text


@pytest.mark.asyncio
async def test_buffer_mode_eof_preserves_partial_and_autocontinues_at_low(
    tmp_path: Path, monkeypatch, caplog
):
    caplog.set_level(logging.DEBUG)
    db, route, usage, ctx = _setup_family_env(tmp_path)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal call_idx
            call_idx += 1
            usage.round = 1
            usage.dispatch()
            if call_idx == 1:
                yield ("body", LONG_PART_A)
                yield ("finish_reason", None)
                yield ("usage", {"prompt_tokens": 50, "completion_tokens": 30, "total_tokens": 80})
                yield ("done", None)
                return
            yield ("body", LONG_PART_B_OVERLAP)
            yield ("finish_reason", 1)
            yield ("usage", {"prompt_tokens": 80, "completion_tokens": 20, "total_tokens": 100})
            yield ("done", None)

    req = GeminiGenerateContentRequest.model_validate(
        {
            "contents": [{"role": "user", "parts": [{"text": "请调用工具或输出"}]}],
            "familyComplete": True,
            "tools": [{"functionDeclarations": [{"name": "my_tool", "description": "demo"}]}],
            "generationConfig": {"thinkingConfig": {"thinkingLevel": "HIGH"}},
        }
    )

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, req, FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert err is None
    assert status == 200
    assert call_idx == 2
    assert captured_reqs[1].generationConfig.thinkingConfig == {"thinkingLevel": "LOW"}
    assert captured_reqs[1].familyComplete is False
    events = _parse_sse_events(chunks)
    full_text = _collect_text(events)
    assert full_text == (
        LONG_PART_A + "这是第二段无缝续写的新内容，用于确认重复前缀会被自动裁掉。"
    )
    assert full_text.count("尾句锚点在这里结束。") == 1
    assert events[-1]["candidates"][0]["finishReason"] == "STOP"
    assert events[-1]["usageMetadata"]["promptTokenCount"] == 130
    assert events[-1]["usageMetadata"]["candidatesTokenCount"] == 50
    assert usage.delivery == "valid_output"
    assert SECRET_TEXT not in caplog.text


@pytest.mark.asyncio
async def test_autocontinue_exhausted_emits_partial_timeout_notice_instead_of_502(
    tmp_path: Path, monkeypatch, caplog
):
    caplog.set_level(logging.DEBUG)
    db, route, usage, ctx = _setup_family_env(tmp_path)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal call_idx
            call_idx += 1
            usage.round = 1
            usage.dispatch()
            if call_idx == 1:
                yield ("body", LONG_PART_A)
            elif call_idx == 2:
                yield ("body", LONG_PART_B_NO_OVERLAP)
            else:
                yield ("body", LONG_PART_C)
            raise TransportError("connection reset mid-stream")

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False), FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert err is None
    assert status == 200
    assert call_idx == 3  # initial + 2 auto-continues
    events = _parse_sse_events(chunks)
    full_text = _collect_text(events)
    assert LONG_PART_A in full_text
    assert LONG_PART_B_NO_OVERLAP in full_text
    assert LONG_PART_C in full_text
    assert wrapper.PARTIAL_DELIVERY_NOTICE in full_text
    assert events[-1]["candidates"][0]["finishReason"] == "MAX_TOKENS"
    assert usage.delivery == "partial_timeout"
    assert SECRET_TEXT not in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case",
    ["safety_8", "tool_10", "thinking_only", "short_text"],
)
async def test_no_autocontinue_on_ineligible_failures(
    tmp_path: Path, monkeypatch, caplog, case: str
):
    caplog.set_level(logging.DEBUG)
    db, route, usage, ctx = _setup_family_env(tmp_path)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal call_idx
            call_idx += 1
            usage.round = 1
            usage.dispatch()
            if case == "safety_8":
                yield ("body", LONG_PART_A)
                yield ("finish_reason", 8)
                yield ("done", None)
            elif case == "tool_10":
                yield ("body", LONG_PART_A)
                yield ("finish_reason", 10)
                yield ("done", None)
            elif case == "thinking_only":
                yield ("thinking", "x" * 200)
                yield ("finish_reason", None)
                yield ("done", None)
            else:
                yield ("body", f"{SECRET_TEXT} 短文本")
                raise TransportError("connection reset mid-stream")

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False), FakeClient(), stream=True
        )
        status, chunks, _err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert call_idx == 1
    assert current_guard.get() is None
    assert status == 200  # native stream already sent initial chunk/thinking before error SSE
    if case == "thinking_only":
        events = _parse_sse_events(chunks)
        body_text = _collect_text(events)
        assert "[提示：" in body_text
        assert "缺少结束标记" in body_text
    else:
        assert any('{"error":' in c for c in chunks)
    assert wrapper.PARTIAL_DELIVERY_NOTICE not in "".join(chunks)
    assert SECRET_TEXT not in caplog.text


@pytest.mark.asyncio
async def test_continuation_round_plain_504_with_seen_true_emits_partial_timeout(
    tmp_path: Path, monkeypatch, caplog
):
    caplog.set_level(logging.DEBUG)
    db, route, usage, ctx = _setup_family_env(tmp_path)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal call_idx
            call_idx += 1
            usage.round = 1
            usage.dispatch()
            g = current_guard.get()
            if call_idx == 1:
                if g is not None:
                    g.observe([("body", LONG_PART_A)], None)
                yield ("body", LONG_PART_A)
                raise TransportError("connection dropped mid-stream")
            # Round 2 hangs while guard.seen is already True -> RequestGuard raises plain HTTPException(504)
            assert g is not None and g.seen is True
            await asyncio.Event().wait()

    monkeypatch.setattr(
        api,
        "limits_for",
        lambda req, model=None: Limits(0.05, 1.0, 300.0, post_first_buffered=2.0),
    )

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False), FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert err is None
    assert status == 200
    assert call_idx == 2
    events = _parse_sse_events(chunks)
    full_text = _collect_text(events)
    assert LONG_PART_A in full_text
    assert wrapper.PARTIAL_DELIVERY_NOTICE in full_text
    assert events[-1]["candidates"][0]["finishReason"] == "MAX_TOKENS"
    assert usage.delivery == "partial_timeout"
    db2 = open_database(tmp_path / "family.db")
    try:
        assert _outcomes(db2, usage.id) == ["stream_interrupted", "timeout"]
    finally:
        db2.close()
    assert SECRET_TEXT not in caplog.text


@pytest.mark.asyncio
async def test_buffer_mode_no_duplicate_append_when_error_after_body_flush(
    tmp_path: Path, monkeypatch, caplog
):
    caplog.set_level(logging.DEBUG)
    db, route, usage, ctx = _setup_family_env(tmp_path)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    async def fake_complete_events(events, mode, *, partial_sink=None):
        nonlocal call_idx
        call_idx += 1
        if call_idx == 1:
            if partial_sink is not None:
                partial_sink.append(LONG_PART_A)
            yield ("body", LONG_PART_A)
            raise TransportError("post-flush error")
        async for ev in orig_complete(events, mode, partial_sink=partial_sink):
            yield ev

    orig_complete = wrapper.complete_events
    monkeypatch.setattr(wrapper, "complete_events", fake_complete_events)

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            usage.round = 1
            usage.dispatch()
            if call_idx == 1:
                yield ("body", LONG_PART_A)
                yield ("done", None)
                return
            yield ("body", LONG_PART_B_OVERLAP)
            yield ("finish_reason", 1)
            yield ("done", None)

    req = GeminiGenerateContentRequest.model_validate(
        {
            "contents": [{"role": "user", "parts": [{"text": "请输出正文"}]}],
            "familyComplete": True,
            "tools": [{"functionDeclarations": [{"name": "my_tool", "description": "demo"}]}],
        }
    )

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, req, FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert call_idx == 2
    assert err is None
    assert status == 200
    events = _parse_sse_events(chunks)
    full_text = _collect_text(events)
    assert full_text.count("尾句锚点在这里结束。") == 1
    assert SECRET_TEXT not in caplog.text


@pytest.mark.asyncio
async def test_wrap_mode_media_event_blocks_autocontinue(
    tmp_path: Path, monkeypatch
):
    db, route, usage, ctx = _setup_family_env(tmp_path)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal call_idx
            call_idx += 1
            usage.round = 1
            usage.dispatch()
            yield ("body", LONG_PART_A)
            yield ("images", [{"mime_type": "image/png", "data": "AA=="}])
            yield ("finish_reason", None)
            yield ("done", None)

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=True), FakeClient(), stream=True
        )
        status, _chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert call_idx == 1
    assert status == 502
    assert err is not None


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["group", "member"])
async def test_first_token_redraw_disabled_falls_back_to_legacy_limits_and_honest_msg(
    tmp_path: Path, monkeypatch, scope: str
):
    from aistudio_api.family.prefs import set_member_prefs

    db, route, usage, ctx = _setup_family_env(
        tmp_path,
        retry_enabled=True,
        first_token_redraw_enabled=(scope != "group"),
        auto_continue_enabled=True,
    )
    if scope == "member":
        set_member_prefs(
            db,
            2,
            retry_mode="off",
            inject_enabled=False,
            inject_position="user_tail",
            inject_text="",
            inject_skip_non_stream=True,
            first_token_redraw_enabled=False,
            auto_continue_enabled=True,
        )
    sleeps = _patch_fast_sleep(monkeypatch)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    seen_model_args: list[str | None] = []

    def spy_limits(req, model=None):
        seen_model_args.append(model)
        return Limits(0.05, 1.0, 30.0, post_first_buffered=2.0)

    monkeypatch.setattr(api, "limits_for", spy_limits)

    attempt_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal attempt_idx
            attempt_idx += 1
            usage.round = 1
            usage.dispatch()
            await asyncio.Event().wait()
            yield ("body", "never")  # pragma: no cover

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(), FakeClient(), stream=True
        )
        status, _, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert seen_model_args == [None]
    assert status == 504
    assert attempt_idx == 1
    assert sleeps == []
    assert err is not None
    assert "连续 3 次" not in err["error"]["message"]
    assert "已停止本次等待" in err["error"]["message"]


@pytest.mark.asyncio
async def test_native_round2_timeout_autocontinues_with_round1_usage(
    tmp_path: Path, monkeypatch
):
    from fastapi import HTTPException

    db, route, usage, ctx = _setup_family_env(tmp_path, auto_continue_enabled=True)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal call_idx
            call_idx += 1
            usage.round = 1
            usage.dispatch()
            if call_idx == 1:
                yield ("body", LONG_PART_A)
                yield (
                    "usage",
                    {"prompt_tokens": 700000, "completion_tokens": 32768, "total_tokens": 732768},
                )
                # Simulate native Round 2 idle 504 after Round 1 already emitted content
                raise HTTPException(504, "模型长时间没有新的生成进展，已停止本次请求。")
            yield ("body", LONG_PART_B_OVERLAP)
            yield ("finish_reason", 1)
            yield (
                "usage",
                {"prompt_tokens": 733000, "completion_tokens": 500, "total_tokens": 733500},
            )
            yield ("done", None)

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False, thinking_level="HIGH"), FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert err is None
    assert status == 200
    assert call_idx == 2
    assert captured_reqs[1].generationConfig.thinkingConfig == {"thinkingLevel": "LOW"}
    events = _parse_sse_events(chunks)
    full_text = _collect_text(events)
    assert full_text.count("尾句锚点在这里结束。") == 1
    assert "无缝续写的新内容" in full_text
    assert events[-1]["usageMetadata"]["promptTokenCount"] == 1433000


@pytest.mark.asyncio
async def test_native_round2_timeout_falls_back_to_partial_notice_when_budget_low(
    tmp_path: Path, monkeypatch
):
    from fastapi import HTTPException

    db, route, usage, ctx = _setup_family_env(tmp_path, auto_continue_enabled=True)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    monkeypatch.setattr(
        api,
        "limits_for",
        lambda req, model=None: Limits(10.0, 10.0, 60.0, post_first_buffered=10.0),
    )

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            usage.round = 1
            usage.dispatch()
            yield ("body", LONG_PART_A)
            yield (
                "usage",
                {"prompt_tokens": 743503, "completion_tokens": 32768, "total_tokens": 776271},
            )
            raise HTTPException(504, "模型长时间没有新的生成进展，已停止本次请求。")

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False, thinking_level="HIGH"), FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert err is None
    assert status == 200
    events = _parse_sse_events(chunks)
    assert wrapper.PARTIAL_DELIVERY_NOTICE.strip() in _collect_text(events)
    assert events[-1]["usageMetadata"]["promptTokenCount"] == 743503
    assert events[-1]["candidates"][0]["finishReason"] == "MAX_TOKENS"


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["group", "member"])
async def test_auto_continue_disabled_skips_continue_and_partial_notice(
    tmp_path: Path, monkeypatch, scope: str
):
    from fastapi import HTTPException
    from aistudio_api.family.prefs import set_member_prefs

    db, route, usage, ctx = _setup_family_env(
        tmp_path, auto_continue_enabled=(scope != "group")
    )
    if scope == "member":
        set_member_prefs(
            db,
            2,
            retry_mode="off",
            inject_enabled=False,
            inject_position="user_tail",
            inject_text="",
            inject_skip_non_stream=True,
            first_token_redraw_enabled=True,
            auto_continue_enabled=False,
        )
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal call_idx
            call_idx += 1
            usage.round = 1
            usage.dispatch()
            yield ("body", LONG_PART_A)
            raise HTTPException(504, "模型长时间没有新的生成进展，已停止本次请求。")

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False, thinking_level="HIGH"), FakeClient(), stream=True
        )
        status, chunks, _ = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert status == 200
    assert call_idx == 1
    raw = "".join(chunks)
    assert wrapper.PARTIAL_DELIVERY_NOTICE.strip() not in raw


@pytest.mark.asyncio
async def test_member_default_auto_continue_is_off(tmp_path: Path, monkeypatch):
    db_path = tmp_path / "family.db"
    db = open_database(db_path)
    bindings = Bindings(db_path)
    bindings.bind(1, 2, "acc_synth", shared=False)
    bindings.pause(1, False)
    # Do NOT touch member_prefs: verify fresh member defaults to auto_continue_enabled=False
    set_group_prefs(
        db,
        retry_enabled=True,
        inject_enabled=False,
        first_token_redraw_enabled=True,
        auto_continue_enabled=True,
    )
    version, slot, member, account = db.execute(
        "SELECT version, slot, member, account FROM bindings WHERE ended_ns IS NULL"
    ).fetchone()
    ctx = SessionContext(auth_user="0", tier="Pro", cookies={"SID": "synth"}, cookie_id="cid1")
    route = Route(
        binding=SimpleNamespace(version=version, slot=slot, member=member, account=account),
        client=SimpleNamespace(),
        ctx=ctx,
    )
    usage = Usage(db, version)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal call_idx
            call_idx += 1
            usage.round = 1
            usage.dispatch()
            yield ("body", LONG_PART_A)
            raise TransportError("stream ended before EOF")

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False, thinking_level="HIGH"), FakeClient(), stream=True
        )
        status, chunks, _ = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert status == 200
    assert call_idx == 1
    assert wrapper.PARTIAL_DELIVERY_NOTICE.strip() not in "".join(chunks)


@pytest.mark.asyncio
@pytest.mark.parametrize("complete", [True, False])
async def test_post_thinking_zero_body_drop_emits_chinese_notice_instead_of_blank(
    tmp_path: Path, monkeypatch, complete: bool
):
    db, route, usage, ctx = _setup_family_env(tmp_path, auto_continue_enabled=False)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            usage.round = 1
            usage.dispatch()
            yield ("thinking", "正在推理第一段")
            yield ("finish_reason", None)
            yield ("done", None)

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=complete, thinking_level="HIGH"), FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert status == 200
    assert err is None
    events = _parse_sse_events(chunks)
    # Thought chunk streamed cleanly
    thought_parts = [
        p.get("text", "")
        for ev in events
        for cand in ev.get("candidates", [])
        for p in cand.get("content", {}).get("parts", [])
        if p.get("thought") is True
    ]
    assert "正在推理第一段" in "".join(thought_parts)
    # Visible Chinese error notice delivered as body text so New API never swallows it
    body_text = _collect_text(events)
    assert "[提示：" in body_text
    assert "缺少结束标记" in body_text
    assert events[-1]["candidates"][0]["finishReason"] == "STOP"


@pytest.mark.asyncio
async def test_pre_yield_error_still_preserves_http_status_code(tmp_path: Path, monkeypatch):
    db, route, usage, ctx = _setup_family_env(tmp_path, auto_continue_enabled=False)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            usage.round = 1
            usage.dispatch()
            yield ("finish_reason", None)
            yield ("done", None)

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False, thinking_level="HIGH"), FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert status == 502
    assert err is not None
    assert "[提示：" not in "".join(chunks)

    assert '"code":504' in raw or '"code": 504' in raw


@pytest.mark.asyncio
async def test_auto_continue_disabled_skips_eof_continuation(
    tmp_path: Path, monkeypatch
):
    db, route, usage, ctx = _setup_family_env(tmp_path, auto_continue_enabled=False)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal call_idx
            call_idx += 1
            usage.round = 1
            usage.dispatch()
            yield ("body", LONG_PART_A)
            raise TransportError("stream ended before EOF")

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False, thinking_level="HIGH"), FakeClient(), stream=True
        )
        status, chunks, _ = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert status == 200
    assert call_idx == 1
    raw = "".join(chunks)
    assert wrapper.PARTIAL_DELIVERY_NOTICE.strip() not in raw


@pytest.mark.asyncio
async def test_member_default_auto_continue_is_off(tmp_path: Path, monkeypatch):
    db_path = tmp_path / "family.db"
    db = open_database(db_path)
    bindings = Bindings(db_path)
    bindings.bind(1, 2, "acc_synth", shared=False)
    bindings.pause(1, False)
    # Do NOT touch member_prefs: verify fresh member defaults to auto_continue_enabled=False
    set_group_prefs(
        db,
        retry_enabled=True,
        inject_enabled=False,
        first_token_redraw_enabled=True,
        auto_continue_enabled=True,
    )
    version, slot, member, account = db.execute(
        "SELECT version, slot, member, account FROM bindings WHERE ended_ns IS NULL"
    ).fetchone()
    ctx = SessionContext(auth_user="0", tier="Pro", cookies={"SID": "synth"}, cookie_id="cid1")
    route = Route(
        binding=SimpleNamespace(version=version, slot=slot, member=member, account=account),
        client=SimpleNamespace(),
        ctx=ctx,
    )
    usage = Usage(db, version)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    call_idx = 0

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            nonlocal call_idx
            call_idx += 1
            usage.round = 1
            usage.dispatch()
            yield ("body", LONG_PART_A)
            raise TransportError("stream ended before EOF")

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False, thinking_level="HIGH"), FakeClient(), stream=True
        )
        status, chunks, _ = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert status == 200
    assert call_idx == 1
    assert wrapper.PARTIAL_DELIVERY_NOTICE.strip() not in "".join(chunks)


@pytest.mark.asyncio
@pytest.mark.parametrize("complete", [True, False])
async def test_post_thinking_zero_body_drop_emits_chinese_notice_instead_of_blank(
    tmp_path: Path, monkeypatch, complete: bool
):
    db, route, usage, ctx = _setup_family_env(tmp_path, auto_continue_enabled=False)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            usage.round = 1
            usage.dispatch()
            yield ("thinking", "正在推理第一段")
            yield ("finish_reason", None)
            yield ("done", None)

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=complete, thinking_level="HIGH"), FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert status == 200
    assert err is None
    events = _parse_sse_events(chunks)
    # Thought chunk streamed cleanly
    thought_parts = [
        p.get("text", "")
        for ev in events
        for cand in ev.get("candidates", [])
        for p in cand.get("content", {}).get("parts", [])
        if p.get("thought") is True
    ]
    assert "正在推理第一段" in "".join(thought_parts)
    # Visible Chinese error notice delivered as body text so New API never swallows it
    body_text = _collect_text(events)
    assert "[提示：" in body_text
    assert "缺少结束标记" in body_text
    assert events[-1]["candidates"][0]["finishReason"] == "STOP"


@pytest.mark.asyncio
async def test_pre_yield_error_still_preserves_http_status_code(tmp_path: Path, monkeypatch):
    db, route, usage, ctx = _setup_family_env(tmp_path, auto_continue_enabled=False)
    captured_reqs: list[GeminiGenerateContentRequest] = []
    _patch_runtime(monkeypatch, ctx, captured_reqs)

    class FakeClient:
        async def stream_generate_content(self, *, model: str, prepared):
            usage.round = 1
            usage.dispatch()
            yield ("finish_reason", None)
            yield ("done", None)

    rtok = family_route.set(route)
    utok = current_usage.set(usage)
    try:
        resp = await api.handle_gemini_generate_content(
            MODEL, _make_req(complete=False, thinking_level="HIGH"), FakeClient(), stream=True
        )
        status, chunks, err = await _collect_stream_response(resp)
    finally:
        usage.close()
        current_usage.reset(utok)
        family_route.reset(rtok)
        db.close()

    assert status == 502
    assert err is not None
    assert "[提示：" not in "".join(chunks)
