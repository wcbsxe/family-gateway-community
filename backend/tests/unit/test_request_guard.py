"""家庭组请求总时限、停滞与取消清理。"""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from aistudio_api.api.schemas import GeminiGenerateContentRequest
from aistudio_api.api.sse import iter_events_with_keepalive
from aistudio_api.application import api_service_gemini as api
from aistudio_api.family.request_guard import (
    DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL,
    LIMITS,
    POST_FIRST_BUFFERED_DEFAULT_S,
    POST_FIRST_BUFFERED_LOW_S,
    FirstTokenTimeoutError,
    Limits,
    RequestGuard,
    current_guard,
    estimate_request_tokens,
    limits_for,
)
from aistudio_api.family.usage import current_usage


def request(complete=False, level="high"):
    return GeminiGenerateContentRequest.model_validate(
        {
            "contents": [{"role": "user", "parts": [{"text": "test"}]}],
            "familyComplete": complete,
            "generationConfig": {"thinkingConfig": {"thinkingLevel": level}},
        }
    )


@pytest.mark.parametrize("complete", [True, False])
@pytest.mark.parametrize("level", ["low", "high", None])
def test_profile(complete, level):
    assert limits_for(request(complete, level)) == LIMITS[complete, level == "low"]


@pytest.mark.asyncio
async def test_counts_and_keepalive():
    guard = RequestGuard(Limits(10, 3, 20), stream=True)
    guard.clock = lambda: guard.start
    guard.observe([("_keepalive", None), ("response_id", "id")], {"prompt_tokens": 8})
    assert not guard.seen
    counts = {"completion_tokens_details": {"reasoning_tokens": 7}}
    guard.observe([], counts)
    first = guard.next_event
    assert guard.seen
    guard.observe([], counts)
    assert guard.next_event == first
    # Windows 上的短等待可能仍落在同一个时钟刻度。
    guard.clock = lambda: guard.start + 0.125
    guard.observe([("tool_calls", [1])], None)
    assert guard.next_event > first


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["first", "idle", "total"])
async def test_deadline_across_heartbeats(reason):
    closed = asyncio.Event()
    limits = {
        "first": Limits(0.05, 1, 2),
        "idle": Limits(1, 0.05, 2),
        "total": Limits(1, 1, 0.05),
    }
    guard = RequestGuard(limits[reason], stream=True)

    async def source():
        try:
            if reason == "idle":
                guard.observe([("thinking", "x")], None)
            while True:
                await asyncio.sleep(0.005)
                if reason == "total":
                    guard.progress()
                yield ": keepalive\n\n"
        finally:
            closed.set()

    result = [chunk async for chunk in api._guarded_stream(source(), guard)]
    assert "504" in result[-1]
    assert {"first": "未开始思考", "idle": "进展", "total": "总时长"}[reason] in result[
        -1
    ]
    assert closed.is_set() and current_guard.get() is None


@pytest.mark.asyncio
async def test_nonstream_timeout_no_replay(monkeypatch):
    monkeypatch.setattr(api, "limits_for", lambda _: Limits(0.04, 1, 2))

    async def hang(*args):
        await asyncio.Event().wait()

    generate = AsyncMock(side_effect=hang)
    monkeypatch.setattr(api, "_do_generate_content", generate)
    token = current_usage.set(SimpleNamespace(start=lambda *_: None))
    try:
        with pytest.raises(HTTPException) as exc:
            await api.handle_gemini_generate_content(
                "gemini-4-neon", request(), None, stream=False
            )
        assert exc.value.status_code == 504
        generate.assert_awaited_once()
    finally:
        current_usage.reset(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("complete", [False, True])
async def test_stream_cleanup(monkeypatch, complete):
    closed = asyncio.Event()
    started = asyncio.Event()

    async def slow(**kwargs):
        try:
            started.set()
            await asyncio.Event().wait()
            yield "body", "unreachable"
        finally:
            closed.set()

    monkeypatch.setattr(api, "ensure_active_account", AsyncMock(return_value=None))
    monkeypatch.setattr(api, "request_context_snapshot", lambda _: None)
    monkeypatch.setattr(api, "request_account", lambda _: (None, ""))
    monkeypatch.setattr(
        api,
        "prepare_content_request",
        AsyncMock(return_value=SimpleNamespace(ctx=None)),
    )
    monkeypatch.setattr(
        api,
        "iter_events_with_keepalive",
        lambda it: iter_events_with_keepalive(it, interval=0.01),
    )
    guard = RequestGuard(Limits(0.12, 1, 2), stream=True)
    response = api._build_gemini_streaming_response(
        client=SimpleNamespace(stream_generate_content=slow),
        req=request(complete),
        model_path="gemini-4-neon",
        mode="buffer" if complete else "native",
        guard=guard,
    )
    sent = []

    async def send(message):
        sent.append(message)

    await response.stream_response(send)
    assert sent[0]["status"] == 504
    assert started.is_set() and closed.is_set()


@pytest.mark.asyncio
async def test_background_progress_extends_wait():
    guard = RequestGuard(Limits(0.25, 0.6, 3), stream=True)
    async with guard.watch():

        async def buffered():
            await asyncio.sleep(0.04)
            current_guard.get().observe([("body", "part")], {})
            await asyncio.sleep(0.26)

        await asyncio.create_task(buffered())
    assert guard.seen and current_guard.get() is None


@pytest.mark.asyncio
@pytest.mark.parametrize("dispatched", [True, False])
async def test_transport_replay_only_before_dispatch(monkeypatch, dispatched):
    from aistudio_api.application import retry_executor as retry
    from aistudio_api.domain.errors import TransportError

    switch = AsyncMock(return_value=True)
    monkeypatch.setattr(retry, "request_account", lambda _: (None, "test"))
    monkeypatch.setattr(retry, "get_max_retries", lambda: 5)
    monkeypatch.setattr(retry, "record_request_rotator_event", lambda *a, **kw: None)
    monkeypatch.setattr(retry, "record_call_history", lambda **kw: None)
    monkeypatch.setattr(
        retry,
        "runtime_state",
        SimpleNamespace(account_service=None, record=lambda *a: None),
    )
    token = current_usage.set(SimpleNamespace(seq=int(dispatched)))
    try:
        attempt = retry.handle_attempt_exception(
            TransportError("test"),
            attempt=0,
            model_path="test",
            normalized_model="test",
            switch_account=switch,
        )
        if dispatched:
            with pytest.raises(HTTPException) as exc:
                await attempt
            assert exc.value.status_code == 502
            switch.assert_not_awaited()
        else:
            assert await attempt
            switch.assert_awaited_once()
    finally:
        current_usage.reset(token)


@pytest.mark.asyncio
async def test_buffered_stream_keeps_first_budget_after_thinking():
    guard = RequestGuard(Limits(0.25, 0.04, 1.0), stream=True, buffered=True)
    guard.observe([("thinking", "x")], None)
    assert guard.seen
    async with guard.watch():
        await asyncio.sleep(0.08)

    native_guard = RequestGuard(Limits(0.25, 0.04, 1.0), stream=True, buffered=False)
    native_guard.observe([("thinking", "x")], None)
    with pytest.raises(HTTPException) as exc:
        async with native_guard.watch():
            await asyncio.sleep(0.08)
    assert exc.value.status_code == 504
    assert "进展" in exc.value.detail

    buffered_first_guard = RequestGuard(Limits(0.06, 0.02, 1.0), stream=True, buffered=True)
    buffered_first_guard.observe([("thinking", "x")], None)
    with pytest.raises(HTTPException) as exc:
        async with buffered_first_guard.watch():
            await asyncio.sleep(0.10)
    assert exc.value.status_code == 504
    assert "进展" in exc.value.detail

    buffered_total_guard = RequestGuard(Limits(0.5, 0.02, 0.05), stream=True, buffered=True)
    buffered_total_guard.observe([("thinking", "x")], None)
    with pytest.raises(HTTPException) as exc:
        async with buffered_total_guard.watch():
            await asyncio.sleep(0.10)
    assert exc.value.status_code == 504
    assert "总时长" in exc.value.detail


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("complete", "tools", "expected_buffered", "expected_mode"),
    [
        (True, None, True, "wrap"),
        (
            True,
            [{"functionDeclarations": [{"name": "lookup", "parameters": {"type": "OBJECT"}}]}],
            True,
            "buffer",
        ),
        (False, None, False, "native"),
    ],
)
async def test_handle_gemini_passes_buffered_flag_for_complete_modes(
    monkeypatch, complete, tools, expected_buffered, expected_mode
):
    captured = {}

    def fake_stream(*, client, req, model_path, mode, guard):
        captured["mode"] = mode
        captured["guard"] = guard
        return "ok"

    monkeypatch.setattr(api, "_build_gemini_streaming_response", fake_stream)
    payload = {
        "contents": [{"role": "user", "parts": [{"text": "test"}]}],
        "familyComplete": complete,
        "generationConfig": {"thinkingConfig": {"thinkingLevel": "high"}},
    }
    if tools is not None:
        payload["tools"] = tools
    req = GeminiGenerateContentRequest.model_validate(payload)
    token = current_usage.set(SimpleNamespace(start=lambda *_: None))
    try:
        result = await api.handle_gemini_generate_content(
            "gemini-4-carbon", req, object(), stream=True
        )
    finally:
        current_usage.reset(token)
    assert result == "ok"
    assert captured["guard"].stream is True
    assert captured["guard"].buffered is expected_buffered
    assert captured["mode"] == expected_mode


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.asyncio
async def test_retry_resets_active_watch_timer_without_faking_seen(stream):
    guard = RequestGuard(Limits(0.20, 1.0, 0.80), stream=stream, buffered=False)
    async with guard.watch():
        await asyncio.sleep(0.08)
        assert guard.extend_for_backoff(0.08) is True
        assert guard.seen is False
        await asyncio.sleep(0.14)  # Past original 0.20s first deadline
        assert guard.reset_first_deadline() is True
        assert guard.seen is False
        await asyncio.sleep(0.10)  # Still alive inside refreshed first deadline & total end
    assert guard.seen is False

    # Same watch enforces refreshed first deadline when exceeded
    guard_first = RequestGuard(Limits(0.18, 1.0, 1.0), stream=stream, buffered=False)
    with pytest.raises(HTTPException) as exc_first:
        async with guard_first.watch():
            await asyncio.sleep(0.08)
            assert guard_first.reset_first_deadline() is True
            assert guard_first.seen is False
            await asyncio.sleep(0.28)
    assert exc_first.value.status_code == 504
    assert isinstance(exc_first.value, FirstTokenTimeoutError)
    assert exc_first.value.first_token_timeout is True
    assert exc_first.value.detail == DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL

    # Same watch still enforces original total end deadline
    guard_total = RequestGuard(Limits(0.8, 1.0, 0.22), stream=stream, buffered=False)
    orig_end = guard_total.end
    with pytest.raises(HTTPException) as exc_total:
        async with guard_total.watch():
            await asyncio.sleep(0.08)
            assert guard_total.reset_first_deadline() is True
            assert guard_total.end == orig_end
            assert guard_total.seen is False
            await asyncio.sleep(0.24)
    assert exc_total.value.status_code == 504
    assert "总时长" in exc_total.value.detail


@pytest.mark.asyncio
async def test_guarded_stream_survives_old_deadline_after_retry_reset():
    guard = RequestGuard(Limits(0.20, 1.0, 1.0), stream=True, buffered=False)

    async def source():
        await asyncio.sleep(0.08)
        assert guard.reset_first_deadline() is True
        await asyncio.sleep(0.15)  # Past original 0.20s deadline, inside refreshed ~0.28s
        yield "data: ok\n\n"

    chunks = [chunk async for chunk in api._guarded_stream(source(), guard)]
    assert chunks == ["data: ok\n\n"]
    assert guard.seen is False


@pytest.mark.asyncio
async def test_nonstream_handle_survives_old_deadline_after_retry_reset(monkeypatch):
    monkeypatch.setattr(api, "limits_for", lambda _: Limits(0.20, 1.0, 1.0))
    observed = {}

    async def fake_generate(*_args):
        g = current_guard.get()
        await asyncio.sleep(0.08)
        assert g is not None and g.reset_first_deadline() is True
        await asyncio.sleep(0.15)  # Past original 0.20s deadline, inside refreshed ~0.28s
        observed["seen"] = g.seen
        return "ok"

    monkeypatch.setattr(api, "_do_generate_content", fake_generate)
    token = current_usage.set(SimpleNamespace(start=lambda *_: None))
    try:
        result = await api.handle_gemini_generate_content(
            "gemini-4-neon", request(), None, stream=False
        )
    finally:
        current_usage.reset(token)
    assert result == "ok"
    assert observed["seen"] is False


@pytest.mark.asyncio
async def test_reset_round_deadline_extends_idle_to_first_without_clearing_seen_or_total():
    guard = RequestGuard(Limits(0.35, 0.10, 0.55), stream=True, buffered=False)
    orig_end = guard.end
    guard.observe([("thinking", "round1")], None)
    assert guard.seen is True
    async with guard.watch():
        await asyncio.sleep(0.05)
        assert guard.reset_round_deadline() is True
        assert guard.seen is True
        assert guard.end == orig_end
        assert guard.counts == (0, 0)
        await asyncio.sleep(0.16)  # Past 0.10s idle, inside 0.35s reset first deadline

    # Still enforces original total deadline after round reset
    guard_total = RequestGuard(Limits(0.80, 0.10, 0.22), stream=True, buffered=False)
    guard_total.observe([("thinking", "round1")], None)
    orig_total = guard_total.end
    with pytest.raises(HTTPException) as exc_total:
        async with guard_total.watch():
            await asyncio.sleep(0.05)
            assert guard_total.reset_round_deadline() is True
            assert guard_total.end == orig_total
            assert guard_total.seen is True
            await asyncio.sleep(0.25)
    assert exc_total.value.status_code == 504
    assert "总时长" in exc_total.value.detail


@pytest.mark.asyncio
async def test_streaming_continuation_resets_guard_round_deadline():
    import json

    from aistudio_api.infrastructure.gateway.client import PreparedRequest
    from aistudio_api.infrastructure.gateway.streaming import StreamingGateway

    sent = 0

    class TwoRoundSession:
        async def send_streaming_request(self, **_kwargs):
            nonlocal sent
            sent += 1
            if sent == 1:
                yield ("status", 200)
                chunk = [
                    [[[[[None, "part1"]], "model"], 22, None, None, None, None, None, None, "cont-1"]],
                    None,
                    [100, 10, 110],
                ]
                yield ("chunk", (")]}'\n[[" + json.dumps(chunk) + "]]").encode("utf-8"))
                return
            await asyncio.sleep(0.24)  # Longer than idle=0.14s, shorter than first=0.55s
            yield ("status", 200)
            chunk = [
                [[[[[None, "part2"]], "model"], 1]],
                None,
                [100, 20, 120],
            ]
            yield ("chunk", (")]}'\n[[" + json.dumps(chunk) + "]]").encode("utf-8"))

    guard = RequestGuard(Limits(0.55, 0.14, 1.2), stream=True, buffered=False)
    prep = PreparedRequest(
        url="https://example.invalid/GenerateContent",
        headers={},
        body=json.dumps(["models/gemini-4-carbon", [], None, [None, None, None, 32768]]),
        model="gemini-4-carbon",
        max_tokens=65536,
    )
    gw = StreamingGateway(session=TwoRoundSession())
    events = []
    async with guard.watch():
        async for ev in gw.stream_chat(request=prep, model="gemini-4-carbon"):
            events.append(ev)
    assert sent == 2
    assert any(k == "body" and v == "part2" for k, v in events)


@pytest.mark.parametrize(
    ("model", "chars", "expected_first"),
    [
        ("gemini-3.8-flash", 100, 90.0),
        ("models/gemini-3.8-flash", 100, 90.0),
        ("gemini-helium", 100, 90.0),
        ("gemini-4-hydrogen", 100, 90.0),
        ("gemini-3.5-flash-lite", 100, 90.0),
        ("gemini-4-neon", 100, 120.0),
        ("gemini-4-neon", 800_000, 150.0),
        ("gemini-4-carbon", 100, 150.0),
        ("gemini-4-carbon", 800_000, 180.0),
    ],
)
def test_tiered_limits_for_model_and_long_context(model, chars, expected_first):
    req_high = GeminiGenerateContentRequest.model_validate(
        {
            "contents": [{"role": "user", "parts": [{"text": "a" * chars}]}],
            "familyComplete": True,
            "generationConfig": {"thinkingConfig": {"thinkingLevel": "high"}},
        }
    )
    lim_high = limits_for(req_high, model=model)
    assert lim_high.first == expected_first
    assert lim_high.idle == LIMITS[True, False].idle
    assert lim_high.total == LIMITS[True, False].total
    assert lim_high.post_first_buffered == POST_FIRST_BUFFERED_DEFAULT_S == 600.0

    req_low = GeminiGenerateContentRequest.model_validate(
        {
            "contents": [{"role": "user", "parts": [{"text": "a" * chars}]}],
            "familyComplete": True,
            "generationConfig": {"thinkingConfig": {"thinkingLevel": "low"}},
        }
    )
    lim_low = limits_for(req_low, model=model)
    assert lim_low.first == expected_first
    assert lim_low.post_first_buffered == POST_FIRST_BUFFERED_LOW_S == 550.0


def test_tiered_limits_env_overrides_and_backward_compat(monkeypatch):
    # 3-arg Limits remains backward compatible
    lim3 = Limits(10, 20, 30)
    assert lim3.first == 10 and lim3.idle == 20 and lim3.total == 30
    assert lim3.post_first_buffered is None
    # limits_for(req) without model stays identical to legacy LIMITS table
    assert limits_for(request(True, "low")) == LIMITS[True, True]
    assert limits_for(request(False, "high"), model=None) == LIMITS[False, False]

    monkeypatch.setenv("FAMILY_FIRST_TIMEOUT_FAST_S", "45")
    monkeypatch.setenv("FAMILY_FIRST_TIMEOUT_NEON_S", "75")
    monkeypatch.setenv("FAMILY_FIRST_TIMEOUT_NEON_LONG_S", "95")
    monkeypatch.setenv("FAMILY_FIRST_TIMEOUT_CARBON_S", "105")
    monkeypatch.setenv("FAMILY_FIRST_TIMEOUT_CARBON_LONG_S", "135")
    monkeypatch.setenv("FAMILY_LONG_CONTEXT_TOKEN_THRESHOLD", "100")

    short_req = request(False, "high")
    long_req = GeminiGenerateContentRequest.model_validate(
        {"contents": [{"role": "user", "parts": [{"text": "x" * 400}]}]}
    )
    assert estimate_request_tokens(long_req) >= 100
    assert limits_for(short_req, model="gemini-3.8-flash").first == 45.0
    assert limits_for(short_req, model="gemini-4-neon").first == 75.0
    assert limits_for(long_req, model="gemini-4-neon").first == 95.0
    assert limits_for(short_req, model="gemini-4-carbon").first == 105.0
    assert limits_for(long_req, model="gemini-4-carbon").first == 135.0
    # Invalid env falls back safely
    monkeypatch.setenv("FAMILY_FIRST_TIMEOUT_FAST_S", "not-a-number")
    assert limits_for(short_req, model="gemini-3.8-flash").first == 90.0


def test_estimate_request_tokens_counts_system_tools_and_media_without_logging(caplog):
    caplog.set_level("DEBUG")
    log_marker = "SYNTHETIC_LOG_MARKER_ABC123"
    req = GeminiGenerateContentRequest.model_validate(
        {
            "systemInstruction": {"role": "user", "parts": [{"text": log_marker}]},
            "contents": [
                {
                    "role": "user",
                    "parts": [
                        {"text": "x" * 400},
                        {"inlineData": {"mimeType": "image/png", "data": "AAAA" * 1000}},
                    ],
                }
            ],
            "tools": [{"functionDeclarations": [{"name": "search", "description": "s" * 400}]}],
        }
    )
    est = estimate_request_tokens(req)
    assert est >= 258 + 200
    assert est < 1000  # media base64 payload bytes are not miscounted as text
    assert log_marker not in caplog.text


@pytest.mark.asyncio
async def test_post_first_buffered_protects_wrap_and_buffer_after_thinking():
    # first is short (0.05s), idle is short (0.04s), post_first_buffered is longer (0.30s)
    guard = RequestGuard(
        Limits(0.05, 0.04, 1.0, post_first_buffered=0.30),
        stream=True,
        buffered=True,
    )
    guard.observe([("thinking", "x")], None)
    assert guard.seen is True
    async with guard.watch():
        await asyncio.sleep(0.12)  # exceeds both first (0.05s) and idle (0.04s)

    # Non-stream also honors post_first_buffered
    ns_guard = RequestGuard(
        Limits(0.05, 0.04, 1.0, post_first_buffered=0.30),
        stream=False,
        buffered=False,
    )
    ns_guard.observe([("thinking", "x")], None)
    async with ns_guard.watch():
        await asyncio.sleep(0.12)

    # Native streaming continues using idle
    native_guard = RequestGuard(
        Limits(0.50, 0.04, 1.0, post_first_buffered=0.30),
        stream=True,
        buffered=False,
    )
    native_guard.observe([("thinking", "x")], None)
    with pytest.raises(HTTPException) as exc:
        async with native_guard.watch():
            await asyncio.sleep(0.10)
    assert exc.value.status_code == 504
    assert not isinstance(exc.value, FirstTokenTimeoutError)
    assert "进展" in exc.value.detail


@pytest.mark.asyncio
async def test_first_token_timeout_error_vs_idle_and_total():
    # First-token timeout raises FirstTokenTimeoutError
    g_first = RequestGuard(Limits(0.05, 1.0, 2.0, 5.0), stream=True, buffered=True)
    err_first = g_first.error()
    assert isinstance(err_first, FirstTokenTimeoutError)
    assert err_first.status_code == 504
    assert err_first.first_token_timeout is True
    assert err_first.detail == (
        "连续 3 次上游排队均未开始思考，已主动取消等待。"
        "当前该模型节点较拥挤，建议稍等片刻重试，或先切换低思考档位 / 其他模型。"
    )
    assert FirstTokenTimeoutError(attempts=2).detail.startswith("连续 2 次上游排队")
    assert FirstTokenTimeoutError("自定义超时").detail == "自定义超时"

    # Idle timeout is plain HTTPException(504), not FirstTokenTimeoutError
    g_idle = RequestGuard(Limits(1.0, 0.05, 2.0), stream=True, buffered=False)
    g_idle.progress()
    err_idle = g_idle.error()
    assert type(err_idle) is HTTPException
    assert err_idle.status_code == 504
    assert not getattr(err_idle, "first_token_timeout", False)
    assert "进展" in err_idle.detail

    # Total timeout is plain HTTPException(504), not FirstTokenTimeoutError
    g_total = RequestGuard(Limits(2.0, 2.0, 0.05), stream=True, buffered=False)
    err_total = g_total.error()
    assert type(err_total) is HTTPException
    assert err_total.status_code == 504
    assert not getattr(err_total, "first_token_timeout", False)
    assert "总时长" in err_total.detail


@pytest.mark.asyncio
async def test_reset_round_deadline_uses_post_first_buffered_for_native_continuation():
    import json

    from aistudio_api.infrastructure.gateway.client import PreparedRequest
    from aistudio_api.infrastructure.gateway.streaming import StreamingGateway

    guard = RequestGuard(
        Limits(first=0.05, idle=0.10, total=1.0, post_first_buffered=0.35),
        stream=True,
        buffered=False,
    )
    orig_end = guard.end
    guard.observe([("thinking", "round1")], None)
    assert guard.seen is True
    async with guard.watch():
        await asyncio.sleep(0.02)
        assert guard.reset_round_deadline() is True
        assert guard.seen is True
        assert guard.end == orig_end
        # Wait longer than both first (0.05s) and idle (0.10s), inside post_first_buffered (0.35s)
        await asyncio.sleep(0.18)

    # Full StreamingGateway integration: Round 2 takes longer than short first (0.08s) and idle (0.10s)
    sent = 0

    class SlowRound2Session:
        async def send_streaming_request(self, **_kwargs):
            nonlocal sent
            sent += 1
            if sent == 1:
                yield ("status", 200)
                chunk = [
                    [[[[[None, "part1"]], "model"], 22, None, None, None, None, None, None, "cont-1"]],
                    None,
                    [100, 10, 110],
                ]
                yield ("chunk", (")]}'\n[[" + json.dumps(chunk) + "]]").encode("utf-8"))
                return
            await asyncio.sleep(0.20)
            yield ("status", 200)
            chunk = [
                [[[[[None, "part2"]], "model"], 1]],
                None,
                [100, 20, 120],
            ]
            yield ("chunk", (")]}'\n[[" + json.dumps(chunk) + "]]").encode("utf-8"))

    gw_guard = RequestGuard(
        Limits(first=0.08, idle=0.10, total=1.2, post_first_buffered=0.50),
        stream=True,
        buffered=False,
    )
    prep = PreparedRequest(
        url="https://example.invalid/GenerateContent",
        headers={},
        body=json.dumps(["models/gemini-4-carbon", [], None, [None, None, None, 32768]]),
        model="gemini-4-carbon",
        max_tokens=65536,
    )
    gw = StreamingGateway(session=SlowRound2Session())
    events = []
    async with gw_guard.watch():
        async for ev in gw.stream_chat(request=prep, model="gemini-4-carbon"):
            events.append(ev)
    assert sent == 2
    assert any(k == "body" and v == "part2" for k, v in events)
    usage_events = [v for k, v in events if k == "usage" and isinstance(v, dict)]
    assert len(usage_events) >= 2
    assert usage_events[0]["prompt_tokens"] == 100
    assert usage_events[-1]["completion_tokens"] == 30
