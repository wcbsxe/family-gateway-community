import asyncio
import json

import pytest

from aistudio_api.api.schemas import GeminiGenerateContentRequest
from aistudio_api.api.sse import iter_events_with_keepalive
from aistudio_api.application import response_wrapper as w
from aistudio_api.application.chat_service import normalize_gemini_request
from aistudio_api.domain.errors import TransportError
from aistudio_api.domain.models import CandidatePart
from aistudio_api.infrastructure.gateway.client import PreparedRequest
from aistudio_api.infrastructure.gateway.streaming import StreamingGateway


def request(**extra):
    return GeminiGenerateContentRequest.model_validate(
        {"contents": [{"role": "user", "parts": [{"text": "test"}]}], **extra}
    )


MODEL = "gemini-4-neon"


@pytest.mark.parametrize("complete", [False, True])
@pytest.mark.parametrize(
    "tools", [None, [{"functionDeclarations": [{"name": "fixture"}]}]]
)
def test_model_tail_continues_once(complete, tools, caplog):
    caplog.set_level("INFO", logger=w.__name__)
    req = request(
        familyComplete=complete,
        tools=tools,
        contents=[
            {"role": "user", "parts": [{"text": "fixture"}]},
            {"role": "model", "parts": [{"text": "private-prefix"}]},
            {"role": "model", "parts": [{"text": "  "}]},
        ],
    )
    before = req.model_dump()
    out, mode = w.prepare(req, "models/gemini-4-carbon")
    assert mode == ("native" if not complete else "buffer" if tools else "wrap")
    assert req.model_dump() == before
    assert out.contents[:2] == req.contents[:2]
    assert len(out.contents) == 3 and out.contents[-1].role == "user"
    assert "继续" in out.contents[-1].parts[0].text
    assert w._normalize_tail(out) is out
    assert normalize_gemini_request(out, "gemini-4-carbon").contents[-1].role == "user"
    if tools:
        assert out.tools is req.tools
    assert "continue_text" in caplog.text and "private-prefix" not in caplog.text


def test_empty_tail_and_unknown_model():
    req = request(
        contents=[
            {"role": "user", "parts": [{"text": "keep"}]},
            {"role": "model", "parts": []},
            {"role": "assistant", "parts": [{"text": "\n"}]},
        ]
    )
    assert w.prepare(req, MODEL)[0].contents == req.contents[:1]
    assert w.prepare(req, "unlisted")[0] is req
    with pytest.raises(w.HTTPException, match="缺少用户输入"):
        w.prepare(request(contents=[{"role": "model", "parts": []}]), MODEL)


@pytest.mark.parametrize("role", ["user", "tool", "function"])
def test_completed_mcp_tail_unchanged(role):
    req = request(
        familyComplete=True,
        tools=[{"functionDeclarations": [{"name": "lookup"}]}],
        contents=[
            {
                "role": "model",
                "parts": [{"functionCall": {"name": "lookup", "id": "1"}}],
            },
            {
                "role": role,
                "parts": [
                    {
                        "functionResponse": {
                            "name": "lookup",
                            "id": "1",
                            "response": {"ok": True},
                        }
                    }
                ],
            },
        ],
    )
    out, mode = w.prepare(req, MODEL)
    assert mode == "buffer" and out.contents is req.contents and out.tools is req.tools
    assert out.generationConfig.thinkingConfig == {"mode": 1}
    assert (
        normalize_gemini_request(out, MODEL).contents[-1].parts[0].function_response[-1]
        == "1"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("stream", [False, True])
async def test_pending_mcp_rejected_before_dispatch(stream):
    from aistudio_api.application.api_service_gemini import (
        handle_gemini_generate_content,
    )

    req = request(
        contents=[
            {"role": "model", "parts": [{"functionCall": {"name": "lookup"}}]},
            {"role": "model", "parts": [{"text": "unfinished"}]},
        ]
    )
    with pytest.raises(w.HTTPException, match="回传工具结果") as exc:
        await handle_gemini_generate_content(MODEL, req, object(), stream=stream)
    assert exc.value.status_code == 400


@pytest.mark.parametrize(
    "part",
    [
        {"text": " ", "thoughtSignature": "opaque"},
        {"text": "thinking", "thought": True},
        {"inlineData": {"mimeType": "image/png", "data": "AA=="}},
    ],
)
def test_non_text_tail_is_not_discarded(part):
    req = request(contents=[{"role": "model", "parts": [part]}])
    with pytest.raises(w.HTTPException, match="非纯文本"):
        w.prepare(req, MODEL)


@pytest.mark.parametrize("model", [MODEL, "gemini-helium", "gemini-4-carbon"])
@pytest.mark.parametrize("level", ["high", "low"])
def test_off_and_opt_in(model, level):
    req = request()
    out, mode = w.prepare(req, model)
    assert mode == "native" and out.contents is req.contents and out.tools is None
    assert out.generationConfig.thinkingConfig == {"mode": 1}
    assert req.generationConfig is None
    req = request(
        familyComplete=True,
        generationConfig={
            "maxOutputTokens": 65536,
            "thinkingConfig": {"thinkingLevel": level},
        },
    )
    wrapped, mode = w.prepare(req, model)
    assert mode == "wrap" and wrapped.contents is req.contents and not req.tools
    normalized = normalize_gemini_request(wrapped, model)
    assert normalized.generation_config_overrides["thinking_config"] == [
        1, None, None, 3 if level == "high" else 1
    ]
    assert w.TOOL in str(normalized.tools)
    assert normalized.tool_config[1] == [2, [w.TOOL]]
    assert wrapped.generationConfig == req.generationConfig
    assert w.prepare(req, "gemini-4-argon")[1] == "native"


@pytest.mark.parametrize(
    "cfg",
    [
        {"responseMimeType": "application/json"},
        {"responseSchema": {"type": "object"}},
        {"responseModalities": ["IMAGE"]},
    ],
)
def test_special_bypass(cfg):
    req = request(familyComplete=True, generationConfig=cfg)
    assert w.prepare(req, MODEL) == (req, "native")


def test_mcp_unchanged():
    req = request(
        familyComplete=True,
        tools=[{"functionDeclarations": [{"name": f"fixture_{i}"} for i in range(19)]}],
    )
    out, mode = w.prepare(req, MODEL)
    assert mode == "buffer" and out.tools is req.tools
    assert out.generationConfig.thinkingConfig == {"mode": 1}
    assert w.TOOL not in str(out.tools)


async def source(*events):
    for event in events:
        yield event


def call(text, ident=""):
    return {"name": w.TOOL, "args": {"display_stream": text}, "call_id": ident}


async def collect(*events, mode="wrap"):
    return [e async for e in w.complete_events(source(*events), mode)]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["native", "wrap", "buffer"])
@pytest.mark.parametrize("code", [1, 19, 77])
async def test_family_wire_empty_or_unknown(mode, code):
    sends = []

    class Session:
        async def send_streaming_request(self, **kw):
            sends.append(1)
            yield "status", 200
            candidate = [[[[True, "test"]], "model"], code]
            yield "chunk", json.dumps([[[[candidate], None, [100, 5, 105]]]]).encode()

    prepared = PreparedRequest(
        url="local", headers={}, body="[]", strict_finish=mode != "native"
    )
    stream = StreamingGateway(session=Session()).stream_chat(
        request=prepared, model="gemini-3.8-flash"
    )
    with pytest.raises(w.DeliveryError) as error:
        _ = [event async for event in w.complete_events(stream, mode)]
    assert error.value.status_code == 502
    assert ("正文" if code == 1 else str(code)) in error.value.detail
    assert len(sends) == 1
    with pytest.raises(w.DeliveryError):
        w.complete_parts([CandidatePart(kind="thinking", text="test")], code, mode)


@pytest.mark.asyncio
async def test_native_preserves_valid_events_and_rejects_missing():
    for event in (("tool_calls", [{"name": "test"}]), ("images", [1]), ("body", "ok")):
        events = [event, ("finish_reason", 1)]
        assert await collect(*events, mode="native") == events
    for event in (("done", None), ("thought_signature", "sig"), ("body", "  ")):
        with pytest.raises(w.DeliveryError):
            await collect(event, ("finish_reason", 1), mode="native")


@pytest.mark.asyncio
async def test_family_route_ledger(tmp_path):
    from aistudio_api.family.bindings import Bindings
    from aistudio_api.family.usage import Usage, current_usage

    b = Bindings(tmp_path / "test.db")
    b.bind(1, 2, "private")
    b.pause(1, False)
    with b.acquire(2) as binding:
        u = Usage(b.db, binding.version)
        token = current_usage.set(u)
        try:
            u.start(MODEL, True, True)
            _, mode = w.prepare(request(familyComplete=True, generationConfig={
                "stopSequences": ["sensitive"], "maxOutputTokens": 8192,
                "responseMimeType": "application/json",
            }), MODEL)
            u.round = 1
            u.dispatch()
            u.observe(19, 0, 12, 0, 0)
            u.finish("unknown")
            with pytest.raises(w.DeliveryError):
                await collect(("finish_reason", 19), mode=mode)
        finally:
            current_usage.reset(token)
            u.close()
    assert b.db.execute("SELECT * FROM delivery_events").fetchone() == (
        u.id, "native", "output_config", 0, 1, 1, 8192, "unknown_finish"
    )
    assert b.db.execute("SELECT finish_code FROM attempt_events").fetchone() == (19,)
    b.close()


@pytest.mark.asyncio
async def test_order_and_duplicate_ids():
    result = await collect(
        ("body", "discard"),
        ("tool_calls", [call("a", "1"), call("a", "1"), call("a", "2"), call("b")]),
        ("finish_reason", 1),
    )
    assert result == [("body", "aab"), ("finish_reason", 1)]


@pytest.mark.asyncio
async def test_unicode_json_fragments():
    s = '海"🌊\n\\'
    data = json.dumps({"display_stream": s})
    events = [("tool_calls", [{"name": w.TOOL, "arguments": x}]) for x in data]
    assert (await collect(*events, ("finish_reason", "STOP")))[0] == ("body", s)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad",
    [
        [("body", "no finish")],
        [("thinking", "thought"), ("finish_reason", 1)],
        [("body", " "), ("finish_reason", 1)],
        [("tool_calls", [{"name": "unexpected"}]), ("finish_reason", 1)],
        [("tool_calls", [{"name": w.TOOL, "arguments": "{"}]), ("finish_reason", 1)],
        [("tool_calls", [call("a", "1"), call("b", "1")]), ("finish_reason", 1)],
        [("body", "x"), ("finish_reason", 22)],
    ],
)
async def test_incomplete(bad):
    with pytest.raises(w.DeliveryError):
        await collect(*bad)


@pytest.mark.asyncio
async def test_refusal_and_length():
    with pytest.raises(w.DeliveryError, match="安全限制"):
        await collect(("body", "hidden"), ("finish_reason", 3))
    assert await collect(("body", "partial"), ("finish_reason", 2)) == [
        ("body", "partial"),
        ("finish_reason", 2),
    ]

@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["native", "buffer", "wrap"])
@pytest.mark.parametrize("code", [2, "MAX_TOKENS"])
async def test_empty_length(mode, code):
    with pytest.raises(w.DeliveryError, match="输出长度上限"):
        w.complete_parts([], code, mode)
    with pytest.raises(w.DeliveryError, match="输出长度上限"):
        await collect(("thinking", "test"), ("finish_reason", code), mode=mode)
    partial = [CandidatePart(kind="text", text="partial", has_text=True)]
    assert w.complete_parts(partial, code, mode)[0].text == "partial"
    if mode != "wrap":
        events = [("tool_calls", [{"name": "test"}]), ("finish_reason", code)]
        assert await collect(*events, mode=mode) == events


@pytest.mark.asyncio
async def test_native_and_mcp():
    events = [
        ("thought_signature", "sig"),
        ("tool_calls", [{"name": w.TOOL, "args": {"picks": [2, 3]}}]),
        ("finish_reason", 1),
        ("usage", {"x": 1}),
    ]
    assert await collect(*events, mode="native") == events
    assert await collect(*events, mode="buffer") == events
    parts = [CandidatePart(kind="function_call", payload=events[1][1][0])]
    assert w.complete_parts(parts, 1, "buffer") is parts


@pytest.mark.asyncio
async def test_limit():
    assert len(await collect(("body", "x" * w.MAX_BYTES), ("finish_reason", 1))) == 513
    with pytest.raises(w.DeliveryError):
        await collect(("body", "🌊" * (w.MAX_BYTES // 4 + 1)), ("finish_reason", 1))


@pytest.mark.asyncio
async def test_parallel():
    async def task(i):
        async def sequence():
            yield "body", str(i)
            await asyncio.sleep(0)
            yield "body", "x"
            yield "finish_reason", 1

        return [
            v async for k, v in w.complete_events(sequence(), "wrap") if k == "body"
        ]

    assert await asyncio.gather(*(task(i) for i in range(12))) == [
        [str(i) + "x"] for i in range(12)
    ]


@pytest.mark.asyncio
async def test_cancel_waiting_for_finish():
    closed = asyncio.Event()

    async def sequence():
        try:
            yield "body", "partial"
            await asyncio.Event().wait()
        finally:
            closed.set()

    events = iter_events_with_keepalive(
        w.complete_events(sequence(), "wrap"), interval=0.01
    )
    assert (await anext(events))[0] == "_keepalive"
    await events.aclose()
    assert closed.is_set()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["continue", "missing", "truncated", "broken"])
async def test_real_parser(case):
    sent = []

    class Session:
        async def send_streaming_request(self, *, body, **_kw):
            sent.append(json.loads(body))
            yield "status", 200
            first = len(sent) == 1
            reason = (
                22 if case == "continue" and first else None if case == "missing" else 1
            )
            candidate = [
                [[[None, "A" if first else "B"]], "model"],
                reason,
                None,
                None,
                None,
                None,
                None,
                None,
                "cont" if reason == 22 else None,
            ]
            frame = json.dumps([[[[candidate], None, [100, 5, 105]]]])
            if case == "truncated":
                frame = frame[:-1]
            if case == "broken":
                frame = frame.replace("105", "105,")
            yield "chunk", frame.encode()

    req = PreparedRequest(
        url="local",
        headers={},
        body=json.dumps(["models/" + MODEL, [], None, [None, None, None, 32768]]),
        strict_finish=True,
        max_tokens=65536,
    )
    stream = StreamingGateway(session=Session()).stream_chat(request=req, model=MODEL)
    if case != "continue":
        with pytest.raises(TransportError):
            await anext(w.complete_events(stream, "wrap"))
        return
    result = [e async for e in w.complete_events(stream, "wrap")]
    assert result[0] == ("body", "AB")
    assert sent[1][16] == "cont" and len(sent) == 2
    assert dict(result)["usage"]["completion_tokens"] == 10


@pytest.mark.asyncio
async def test_real_timeout_propagates():
    async def upstream():
        yield "body", "first"
        raise TimeoutError("provider timeout")

    events = iter_events_with_keepalive(upstream())
    assert await anext(events) == ("body", "first")
    with pytest.raises(TimeoutError, match="provider timeout"):
        await anext(events)


@pytest.mark.asyncio
async def test_real_stream_has_no_early_body():
    gate = asyncio.Event()

    async def delayed():
        yield "body", "first"
        await gate.wait()
        yield "body", "last"
        yield "finish_reason", 1
        yield "usage", {"completion_tokens": 9}

    events = iter_events_with_keepalive(
        w.complete_events(delayed(), "wrap"), interval=0.01
    )
    assert (await anext(events))[0] == "_keepalive"
    gate.set()
    result = [event async for event in events if event[0] != "_keepalive"]
    assert result == [
        ("body", "firstlast"),
        ("finish_reason", 1),
        ("usage", {"completion_tokens": 9}),
    ]


@pytest.mark.asyncio
async def test_flash_requires_terminal_only_when_enabled():
    class Session:
        async def send_streaming_request(self, **_kw):
            yield "status", 200
            yield "chunk", b"[]"

    gateway = StreamingGateway(session=Session())
    req = PreparedRequest(url="local", headers={}, body="[]")

    async def run():
        return [
            event
            async for event in gateway.stream_chat(
                request=req, model="gemini-3.8-flash"
            )
        ]

    assert ("finish_reason", 1) in await run()
    req.strict_finish = True
    with pytest.raises(TransportError):
        await run()


def test_refused_tool_payload_is_not_delivered():
    parts = [CandidatePart(kind="function_call", payload=call("discard"))]
    for mode in ("wrap", "buffer"):
        with pytest.raises(w.DeliveryError, match="安全限制"):
            w.complete_parts(parts, 3, mode)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["native", "buffer", "wrap"])
@pytest.mark.parametrize("reason", [8, "8", "PROHIBITED_CONTENT"])
async def test_policy_error_reaches_client(mode, reason):
    from aistudio_api.api.sse import format_sse_error

    with pytest.raises(w.DeliveryError, match="内容安全限制") as exc:
        await collect(("finish_reason", reason), mode=mode)
    payload = json.loads(format_sse_error(exc.value).split("data:", 1)[1])
    assert "结束码 8" in payload["error"]["message"]
    with pytest.raises(w.DeliveryError, match="结束码 8"):
        w.complete_parts([], reason, mode)


@pytest.mark.parametrize("reason", range(3, 19))
def test_abnormal_finish_is_not_empty_success(reason):
    with pytest.raises(w.DeliveryError, match=f"结束码 {reason}）"):
        w.check_finish(reason)


@pytest.mark.asyncio
async def test_real_tool_late_failure_does_not_leak():
    async def events():
        yield "tool_calls", [{"name": "fixture_8", "args": {"picks": [1, 2]}}]
        raise TransportError("interrupted")

    with pytest.raises(TransportError):
        await anext(w.complete_events(events(), "buffer"))


def test_check_finish_thinking_only_round_limit_message():
    with pytest.raises(w.DeliveryError) as exc:
        w.check_finish(None, thinking_only=True, elapsed_seconds=600.0)
    assert exc.value.status_code == 502
    assert "10 分钟" in exc.value.detail
    assert "低思考" in exc.value.detail

    with pytest.raises(w.DeliveryError, match="缺少结束标记"):
        w.check_finish(None, thinking_only=True, elapsed_seconds=30.0)

    with pytest.raises(w.DeliveryError, match="缺少结束标记"):
        w.check_finish(None, thinking_only=False, elapsed_seconds=600.0)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["buffer", "native"])
async def test_complete_events_reports_10min_thinking_only_interrupt(monkeypatch, mode):
    from types import SimpleNamespace

    ticks = [100.0, 700.0]
    monkeypatch.setattr(
        w,
        "time",
        SimpleNamespace(
            monotonic=lambda: ticks.pop(0) if len(ticks) > 1 else ticks[0],
            time_ns=w.time.time_ns,
        ),
    )

    async def events():
        yield "thinking", "still reasoning..."

    with pytest.raises(w.DeliveryError) as exc:
        async for _ in w.complete_events(events(), mode):
            pass
    assert "10 分钟" in exc.value.detail
    assert "低思考" in exc.value.detail


def test_complete_parts_reports_10min_thinking_only_interrupt():
    from types import SimpleNamespace

    from aistudio_api.family.usage import current_usage

    fake_usage = SimpleNamespace(
        attempt_started_ns=w.time.time_ns() - 600 * 1_000_000_000,
        delivery="unconfirmed",
    )
    token = current_usage.set(fake_usage)
    try:
        parts = [CandidatePart(kind="thinking", text="long thought")]
        with pytest.raises(w.DeliveryError) as exc:
            w.complete_parts(parts, None, "buffer")
        assert "10 分钟" in exc.value.detail
        assert fake_usage.delivery == "missing_finish"
    finally:
        current_usage.reset(token)


@pytest.mark.parametrize("complete", [False, True])
def test_model_tail_with_thought_and_visible_text_continues(complete, caplog):
    caplog.set_level("INFO", logger=w.__name__)
    req = request(
        familyComplete=complete,
        contents=[
            {"role": "user", "parts": [{"text": "hello"}]},
            {
                "role": "model",
                "parts": [
                    {"text": "hidden thought", "thought": True},
                    {"text": "real answer", "thoughtSignature": "sig-opaque"},
                ],
            },
        ],
    )
    before = req.model_dump()
    out, mode = w.prepare(req, MODEL)
    assert mode == ("wrap" if complete else "native")
    assert req.model_dump() == before
    assert len(out.contents) == 3
    assert out.contents[1].role == "model"
    assert len(out.contents[1].parts) == 1
    assert out.contents[1].parts[0].text == "real answer"
    assert out.contents[1].parts[0].thought is None
    assert out.contents[1].parts[0].thoughtSignature is None
    assert out.contents[2].role == "user"
    assert "继续" in out.contents[2].parts[0].text
    assert "continue_text" in caplog.text


@pytest.mark.parametrize("key,raw", [("thinkingLevel", "minimal"), ("thinkingLevel", "MINIMAL"), ("thinking_level", "minimal")])
def test_flash_minimal_thinking_disabled_to_off(key, raw):
    req = request(generationConfig={"thinkingConfig": {key: raw}})
    before = req.model_dump()
    out, mode = w.prepare(req, "models/gemini-3.8-flash")
    assert mode == "native"
    assert req.model_dump() == before
    assert key not in out.generationConfig.thinkingConfig
    assert out.generationConfig.thinkingConfig["mode"] == 0
    assert out.generationConfig.thinkingConfig["thinkingBudget"] == 0
    normalized = normalize_gemini_request(out, "gemini-3.8-flash")
    assert normalized.generation_config_overrides["thinking_config"] == [0, 0]

    untouched = request(generationConfig={"thinkingConfig": {"thinkingLevel": "high"}})
    assert w.prepare(untouched, "gemini-3.8-flash")[0] is untouched


@pytest.mark.parametrize("complete", [False, True])
def test_mid_history_plain_model_merged_into_tool_call(complete, caplog):
    caplog.set_level("INFO", logger=w.__name__)
    req = request(
        familyComplete=complete,
        tools=[{"functionDeclarations": [{"name": "lookup"}]}],
        contents=[
            {"role": "user", "parts": [{"text": "start"}]},
            {"role": "model", "parts": [{"text": "chatter"}]},
            {
                "role": "model",
                "parts": [
                    {
                        "functionCall": {"name": "lookup", "id": "1"},
                        "thoughtSignature": "sig-keep",
                    }
                ],
            },
            {
                "role": "tool",
                "parts": [
                    {
                        "functionResponse": {
                            "name": "lookup",
                            "id": "1",
                            "response": {"ok": True},
                        }
                    }
                ],
            },
            {"role": "user", "parts": [{"text": "next"}]},
        ],
    )
    before = req.model_dump()
    out, mode = w.prepare(req, MODEL)
    assert mode == ("buffer" if complete else "native")
    assert req.model_dump() == before
    assert len(out.contents) == 4
    assert out.contents[0].role == "user"
    assert out.contents[1].role == "model"
    assert out.contents[1].parts[0].text == "chatter"
    assert out.contents[1].parts[1].functionCall.id == "1"
    assert out.contents[1].parts[1].thoughtSignature == "sig-keep"
    assert out.contents[2].role == "tool"
    assert out.contents[3].role == "user"
    assert "merge_tool_order count=1" in caplog.text
    assert normalize_gemini_request(out, MODEL).contents[1].parts[1].function_call


def test_mid_history_multi_model_and_after_tool_merged_and_tail_combo():
    req = request(
        familyComplete=True,
        tools=[{"functionDeclarations": [{"name": "lookup"}]}],
        contents=[
            {"role": "user", "parts": [{"text": "start"}]},
            {"role": "model", "parts": [{"text": "m1"}]},
            {"role": "assistant", "parts": [{"text": "m2"}]},
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "1"}}]},
            {
                "role": "tool",
                "parts": [
                    {"functionResponse": {"name": "lookup", "id": "1", "response": {"ok": True}}}
                ],
            },
            {"role": "model", "parts": [{"text": "m3"}]},
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "2"}}]},
            {
                "role": "tool",
                "parts": [
                    {"functionResponse": {"name": "lookup", "id": "2", "response": {"ok": True}}}
                ],
            },
            {"role": "model", "parts": [{"text": "tail-text"}]},
        ],
    )
    out, mode = w.prepare(req, MODEL)
    assert mode == "buffer"
    assert [c.role for c in out.contents] == ["user", "model", "tool", "model", "tool", "model", "user"]
    assert [p.text for p in out.contents[1].parts[:2]] == ["m1", "m2"]
    assert out.contents[1].parts[2].functionCall.id == "1"
    assert out.contents[3].parts[0].text == "m3"
    assert out.contents[3].parts[1].functionCall.id == "2"
    assert out.contents[5].parts[0].text == "tail-text"
    assert "继续" in out.contents[6].parts[0].text


def test_consecutive_plain_model_turns_untouched():
    req = request(
        contents=[
            {"role": "user", "parts": [{"text": "start"}]},
            {"role": "model", "parts": [{"text": "a"}]},
            {"role": "model", "parts": [{"text": "b"}]},
            {"role": "user", "parts": [{"text": "next"}]},
        ]
    )
    out, _ = w.prepare(req, MODEL)
    assert out.contents is req.contents
    assert out.generationConfig.thinkingConfig == {"mode": 1}


def test_mid_history_tool_turn_order_rejected(caplog):
    caplog.set_level("INFO", logger=w.__name__)
    orphan_fc = request(
        contents=[
            {"role": "user", "parts": [{"text": "start"}]},
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "1"}}]},
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "2"}}]},
            {
                "role": "tool",
                "parts": [
                    {"functionResponse": {"name": "lookup", "id": "2", "response": {"ok": True}}}
                ],
            },
            {"role": "user", "parts": [{"text": "next"}]},
        ]
    )
    with pytest.raises(w.HTTPException, match="工具调用顺序异常") as exc:
        w.prepare(orphan_fc, MODEL)
    assert exc.value.status_code == 400
    assert "family_tail=tool_order" in caplog.text

    leading_model = request(
        contents=[
            {"role": "model", "parts": [{"text": "greeting"}]},
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "1"}}]},
            {
                "role": "tool",
                "parts": [
                    {"functionResponse": {"name": "lookup", "id": "1", "response": {"ok": True}}}
                ],
            },
            {"role": "user", "parts": [{"text": "next"}]},
        ]
    )
    with pytest.raises(w.HTTPException, match="工具调用顺序异常") as exc2:
        w.prepare(leading_model, MODEL)
    assert exc2.value.status_code == 400

    trailing_pending = request(
        contents=[
            {"role": "user", "parts": [{"text": "start"}]},
            {"role": "model", "parts": [{"text": "chatter"}]},
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "1"}}]},
        ]
    )
    with pytest.raises(w.HTTPException, match="回传工具结果") as exc3:
        w.prepare(trailing_pending, MODEL)
    assert exc3.value.status_code == 400

    good = request(
        contents=[
            {"role": "user", "parts": [{"text": "start"}]},
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "1"}}]},
            {
                "role": "tool",
                "parts": [
                    {"functionResponse": {"name": "lookup", "id": "1", "response": {"ok": True}}}
                ],
            },
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "2"}}]},
            {
                "role": "tool",
                "parts": [
                    {"functionResponse": {"name": "lookup", "id": "2", "response": {"ok": True}}}
                ],
            },
        ]
    )
    good_out, _ = w.prepare(good, MODEL)
    assert good_out.contents is good.contents
    assert good_out.generationConfig.thinkingConfig == {"mode": 1}


@pytest.mark.asyncio
async def test_wrap_tool_spec_only_on_wrap_and_idempotent_with_prefs():
    from aistudio_api.family.prefs import EffectivePrefs

    # Plain text wrap carries enhanced description & field description once
    req = request(
        familyComplete=True,
        systemInstruction={"role": "user", "parts": [{"text": "base-sys"}]},
        contents=[{"role": "user", "parts": [{"text": "write markdown"}]}],
    )
    prefs = EffectivePrefs(
        retry_mode="off",
        inject_enabled=True,
        inject_position="user_tail",
        inject_text="MY_PERSONAL_PREF",
        inject_skip_non_stream=True,
        group_retry_enabled=True,
        group_inject_enabled=True,
    )
    wrapped, mode = w.prepare(req, MODEL, stream=True, prefs=prefs)
    assert mode == "wrap"
    assert len(wrapped.tools) == 1
    decls = wrapped.tools[0].functionDeclarations
    assert len(decls) == 1
    decl = decls[0]
    assert decl["name"] == w.TOOL
    desc = decl["description"]
    assert w.TOOL in desc and "display_stream" in desc
    assert "Markdown" in desc and "line breaks" in desc
    assert "Do not repeat" in desc and "do not mention" in desc
    assert "output_reply" not in str(wrapped.tools)
    assert '"content"' not in str(wrapped.tools)
    assert w.TOOL not in str(wrapped.systemInstruction)
    assert w.TOOL not in str(wrapped.contents)
    assert [p.text for p in wrapped.contents[-1].parts] == ["write markdown", "MY_PERSONAL_PREF"]

    # Repeated prepare (e.g. retry) stays wrap and does not duplicate descriptions
    wrapped2, mode2 = w.prepare(wrapped, MODEL, stream=True)
    assert mode2 == "wrap" and wrapped2 is wrapped
    assert len(wrapped2.tools[0].functionDeclarations) == 1
    assert wrapped2.tools[0].functionDeclarations[0]["description"] == desc

    # Normalized wire payload preserves tool description & schema cleanly
    norm = normalize_gemini_request(wrapped, MODEL)
    assert w.TOOL in str(norm.tools)
    assert "display_stream" in str(norm.tools)
    assert norm.tool_config[1] == [2, [w.TOOL]]

    # Non-wrap routes never attach wrap tool description
    native_req = request(familyComplete=False)
    native_out, native_mode = w.prepare(native_req, MODEL, stream=True, prefs=prefs)
    assert native_mode == "native" and native_out.tools is None

    mcp_req = request(
        familyComplete=True,
        tools=[{"functionDeclarations": [{"name": "ext_tool", "description": "ext"}]}],
    )
    mcp_out, mcp_mode = w.prepare(mcp_req, MODEL, stream=True, prefs=prefs)
    assert mcp_mode == "buffer" and w.TOOL not in str(mcp_out.tools)

    media_req = request(
        familyComplete=True,
        contents=[{"role": "user", "parts": [{"inlineData": {"mimeType": "image/png", "data": "AA=="}}]}],
    )
    media_out, media_mode = w.prepare(media_req, MODEL, stream=True, prefs=prefs)
    assert media_mode == "buffer" and media_out.tools is None

    json_req = request(
        familyComplete=True,
        generationConfig={"responseMimeType": "application/json"},
    )
    json_out, json_mode = w.prepare(json_req, MODEL, stream=True, prefs=prefs)
    assert json_mode == "native" and json_out.tools is None

    cache_req = request(familyComplete=True, cachedContent="cachedContents/abc")
    cache_out, cache_mode = w.prepare(cache_req, MODEL, stream=True, prefs=prefs)
    assert cache_mode == "buffer" and cache_out.tools is None

    tool_resp_req = request(
        familyComplete=True,
        contents=[
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "1"}}]},
            {"role": "tool", "parts": [{"functionResponse": {"name": "lookup", "id": "1", "response": {"ok": True}}}]},
        ],
    )
    tr_out, tr_mode = w.prepare(tool_resp_req, MODEL, stream=True, prefs=prefs)
    assert tr_mode == "buffer" and tr_out.tools is None

    # Extraction delivers multi-paragraph Markdown once, discarding duplicate plain text
    md = "# Title\n\nParagraph 1.\n\n- item 1\n- item 2\n"
    res = await collect(("body", "dup plain"), ("tool_calls", [call(md, "c1")]), ("finish_reason", 1))
    assert res == [("body", md), ("finish_reason", 1)]
    parts = w.complete_parts(
        [
            CandidatePart(kind="text", text="dup plain", has_text=True),
            CandidatePart(kind="function_call", payload=call(md, "c1")),
        ],
        1,
        "wrap",
    )
    assert [p.text for p in parts] == [md]


@pytest.mark.parametrize("pos", ["user_tail", "system_suffix", "system_prefix"])
@pytest.mark.parametrize("complete", [False, True])
def test_prepare_repeat_with_same_prefs_is_idempotent(pos: str, complete: bool):
    from aistudio_api.family.prefs import EffectivePrefs

    marker = "MEMBER_PREF_ONCE_ONLY"
    prefs = EffectivePrefs(
        retry_mode="off",
        inject_enabled=True,
        inject_position=pos,
        inject_text=marker,
        inject_skip_non_stream=True,
        group_retry_enabled=True,
        group_inject_enabled=True,
    )
    req = request(
        familyComplete=complete,
        systemInstruction={"role": "user", "parts": [{"text": "sys"}]},
        contents=[{"role": "user", "parts": [{"text": "hello"}]}],
    )
    out1, mode1 = w.prepare(req, MODEL, stream=True, prefs=prefs)
    out2, mode2 = w.prepare(out1, MODEL, stream=True, prefs=prefs)
    assert mode1 == mode2 == ("wrap" if complete else "native")
    assert str(out1.model_dump()).count(marker) == 1
    assert str(out2.model_dump()).count(marker) == 1
    if complete:
        assert len(out2.tools[0].functionDeclarations) == 1
        assert str(out2.tools).count(w.WRAP_TOOL_DESCRIPTION) == 1

    # Does not delete duplicate text already written by the user
    dup_req = request(
        familyComplete=complete,
        systemInstruction={"role": "user", "parts": [{"text": marker if pos != "user_tail" else "sys"}]},
        contents=[{"role": "user", "parts": [{"text": marker if pos == "user_tail" else "hello"}]}],
    )
    dup1, _ = w.prepare(dup_req, MODEL, stream=True, prefs=prefs)
    dup2, _ = w.prepare(dup1, MODEL, stream=True, prefs=prefs)
    assert str(dup1.model_dump()).count(marker) == 2
    assert str(dup2.model_dump()).count(marker) == 2


def test_delivery_events_has_tools_tracks_client_tools_only(tmp_path):
    from aistudio_api.family.bindings import Bindings
    from aistudio_api.family.usage import Usage, current_usage

    b = Bindings(tmp_path / "tools_metric.db")
    b.bind(1, 2, "acc-1")
    b.pause(1, False)
    try:
        cases = [
            ("native_plain", request(familyComplete=False), False, "native", 0),
            ("wrap_plain", request(familyComplete=True), True, "wrap", 0),
            (
                "mcp_tools",
                request(
                    familyComplete=True,
                    tools=[{"functionDeclarations": [{"name": "lookup"}]}],
                ),
                False,
                "buffer",
                1,
            ),
        ]
        for label, req, repeat, exp_mode, exp_has_tools in cases:
            with b.acquire(2) as binding:
                u = Usage(b.db, binding.version)
                tok = current_usage.set(u)
                try:
                    u.start(MODEL, True, bool(req.familyComplete))
                    out, mode = w.prepare(req, MODEL)
                    assert mode == exp_mode, label
                    if repeat:
                        out, mode = w.prepare(out, MODEL)
                        assert mode == exp_mode, label
                finally:
                    current_usage.reset(tok)
                    u.close()
                row = b.db.execute(
                    "SELECT mode, has_tools FROM delivery_events WHERE request_id=?",
                    (u.id,),
                ).fetchone()
                assert row == (exp_mode, exp_has_tools), label
    finally:
        b.close()


@pytest.mark.parametrize("mode", ["native", "buffer", "wrap"])
@pytest.mark.parametrize("code", [2, "MAX_TOKENS"])
def test_thinking_only_max_tokens_detailed_chinese_hint(mode, code):
    parts = [CandidatePart(kind="thinking", text="reasoning consumed output cap")]
    with pytest.raises(w.DeliveryError) as exc:
        w.complete_parts(parts, code, mode)
    assert exc.value.status_code == 502
    assert "思考阶段" in exc.value.detail
    assert "MAX_TOKENS" in exc.value.detail
    assert "3.8 Flash" in exc.value.detail
    assert "降低思考档位" in exc.value.detail


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["native", "buffer", "wrap"])
async def test_complete_events_thinking_only_max_tokens_hint(mode):
    async def events():
        yield "thinking", "reasoning only"
        yield "finish_reason", 2

    with pytest.raises(w.DeliveryError) as exc:
        async for _ in w.complete_events(events(), mode):
            pass
    assert exc.value.status_code == 502
    assert "思考阶段" in exc.value.detail
    assert "MAX_TOKENS" in exc.value.detail
    assert "3.8 Flash" in exc.value.detail
    assert "降低思考档位" in exc.value.detail


def test_auto_continue_constants_and_env(monkeypatch):
    assert w.MAX_AUTO_CONTINUES == 2
    assert w.MIN_PARTIAL_CHARS == 100
    assert w.AUTO_CONTINUE_MIN_BUDGET_S == 180.0
    assert w.OVERLAP_BUFFER_CHARS == 200
    assert "严格紧接最后一句" in w.CONTINUATION_PROMPT
    assert "直接发送「继续」接写" in w.PARTIAL_DELIVERY_NOTICE

    monkeypatch.delenv("FAMILY_AUTO_CONTINUE_MAX", raising=False)
    assert w.max_auto_continues() == 2
    monkeypatch.setenv("FAMILY_AUTO_CONTINUE_MAX", "0")
    assert w.max_auto_continues() == 0
    monkeypatch.setenv("FAMILY_AUTO_CONTINUE_MAX", "3")
    assert w.max_auto_continues() == 3
    monkeypatch.setenv("FAMILY_AUTO_CONTINUE_MAX", "-1")
    assert w.max_auto_continues() == 0
    monkeypatch.setenv("FAMILY_AUTO_CONTINUE_MAX", "not-an-int")
    assert w.max_auto_continues() == 2


def test_is_interrupted_finish():
    for reason in (None, 0, "0", "", "FINISH_REASON_UNSPECIFIED", "missing_finish", "stream_interrupted"):
        assert w.is_interrupted_finish(reason) is True
    for reason in (False, True, 1, 2, "STOP", "MAX_TOKENS", 8, "PROHIBITED_CONTENT", 10, 18, 19, 401, 403, 429, 503):
        assert w.is_interrupted_finish(reason) is False


def test_can_auto_continue_all_five_gates(monkeypatch):
    monkeypatch.delenv("FAMILY_AUTO_CONTINUE_MAX", raising=False)
    text = "合成测试正文内容" * 20  # >= 100 chars

    # Positive baseline across supported modes and interrupted reasons
    for mode in ("native", "buffer", "wrap"):
        for reason in (None, 0, "0", "", "missing_finish", "stream_interrupted"):
            assert w.can_auto_continue(
                finish_reason=reason,
                partial_text=text,
                mode=mode,
                continues_used=0,
                remaining_budget_s=240.0,
            ) is True

    # Remaining budget None is allowed
    assert w.can_auto_continue(
        finish_reason=None, partial_text=text, remaining_budget_s=None
    ) is True

    # Boundary: exactly MIN_PARTIAL_CHARS and AUTO_CONTINUE_MIN_BUDGET_S
    assert w.can_auto_continue(
        finish_reason=None,
        partial_text="a" * w.MIN_PARTIAL_CHARS,
        remaining_budget_s=w.AUTO_CONTINUE_MIN_BUDGET_S,
        continues_used=1,
    ) is True

    # Gate 1: terminal finish codes 1..18 and HTTP errors must NOT continue
    for code in range(1, 19):
        assert w.can_auto_continue(finish_reason=code, partial_text=text) is False
    for label in ("STOP", "MAX_TOKENS", "PROHIBITED_CONTENT", "MALFORMED_FUNCTION_CALL"):
        assert w.can_auto_continue(finish_reason=label, partial_text=text) is False
    for status in (401, 403, 429, 503, 500):
        assert w.can_auto_continue(
            finish_reason=None, error_status=status, partial_text=text
        ) is False
    assert w.can_auto_continue(finish_reason=False, partial_text=text) is False

    # Gate 2: substantial visible text, never thinking_only
    assert w.can_auto_continue(
        finish_reason=None, partial_text="a" * (w.MIN_PARTIAL_CHARS - 1)
    ) is False
    assert w.can_auto_continue(
        finish_reason=None, partial_text=("   " + "a" * (w.MIN_PARTIAL_CHARS - 1) + "   ")
    ) is False
    assert w.can_auto_continue(
        finish_reason=None, partial_text=text, thinking_only=True
    ) is False

    # Gate 3: pure text output phase
    assert w.can_auto_continue(
        finish_reason=None, partial_text=text, in_tool_call=True
    ) is False
    assert w.can_auto_continue(
        finish_reason=None, partial_text=text, has_media=True
    ) is False
    assert w.can_auto_continue(
        finish_reason=None, partial_text=text, structured_output=True
    ) is False
    assert w.can_auto_continue(
        finish_reason=None, partial_text=text, mode="other"
    ) is False

    # Gate 4: continuation limit, env=0, MAX_BYTES
    assert w.can_auto_continue(
        finish_reason=None, partial_text=text, continues_used=2
    ) is False
    assert w.can_auto_continue(
        finish_reason=None, partial_text=text, continues_used=1, max_continues=1
    ) is False
    monkeypatch.setenv("FAMILY_AUTO_CONTINUE_MAX", "0")
    assert w.can_auto_continue(
        finish_reason=None, partial_text=text, continues_used=0
    ) is False
    monkeypatch.delenv("FAMILY_AUTO_CONTINUE_MAX", raising=False)
    assert w.can_auto_continue(
        finish_reason=None, partial_text="x" * w.MAX_BYTES
    ) is False

    # Gate 5: remaining budget below minimum
    assert w.can_auto_continue(
        finish_reason=None,
        partial_text=text,
        remaining_budget_s=w.AUTO_CONTINUE_MIN_BUDGET_S - 0.1,
    ) is False


@pytest.mark.parametrize("model", [MODEL, "gemini-4-carbon", "gemini-3.8-flash"])
@pytest.mark.parametrize("pos", ["user_tail", "system_suffix", "system_prefix"])
def test_build_continuation_request_forces_low_no_mutation_no_reinject(model, pos, caplog):
    from aistudio_api.family.prefs import EffectivePrefs

    caplog.set_level("INFO", logger=w.__name__)
    secret_pref = "SYNTHETIC_MEMBER_PREF_TOKEN"
    partial_text = "SYNTHETIC_PARTIAL_MODEL_TEXT_" + ("甲乙丙丁" * 30)
    prefs = EffectivePrefs(
        retry_mode="off",
        inject_enabled=True,
        inject_position=pos,
        inject_text=secret_pref,
        inject_skip_non_stream=True,
        group_retry_enabled=True,
        group_inject_enabled=True,
    )
    orig = request(
        familyComplete=True,
        systemInstruction={"role": "user", "parts": [{"text": "sys-prompt"}]},
        contents=[{"role": "user", "parts": [{"text": "SYNTHETIC_USER_QUESTION"}]}],
        generationConfig={
            "temperature": 0.7,
            "maxOutputTokens": 16384,
            "thinkingConfig": {
                "thinkingLevel": "HIGH",
                "thinking_level": "HIGH",
                "level": "HIGH",
                "thinkingBudget": 8192,
                "thinking_budget": 8192,
                "budget": 8192,
                "mode": 2,
                "includeThoughts": True,
            },
        },
    )
    before = orig.model_dump()
    prepared, mode = w.prepare(orig, model, stream=True, prefs=prefs)
    assert mode == "wrap"
    assert w._is_wrap_tool_request(prepared)

    cont = w.build_continuation_request(prepared, partial_text, model)
    assert orig.model_dump() == before
    assert cont.familyComplete is False
    assert cont.tools is None
    assert cont.toolConfig is None
    assert len(cont.contents) == len(prepared.contents) + 2
    assert cont.contents[-2].role == "model"
    assert cont.contents[-2].parts[0].text == partial_text
    assert cont.contents[-1].role == "user"
    assert cont.contents[-1].parts[0].text == w.CONTINUATION_PROMPT

    tc = cont.generationConfig.thinkingConfig
    assert tc["thinkingLevel"] == "LOW"
    for key in ("thinking_level", "level", "thinkingBudget", "thinking_budget", "budget", "mode"):
        assert key not in tc
    assert tc["includeThoughts"] is True
    assert cont.generationConfig.temperature == 0.7
    assert cont.generationConfig.maxOutputTokens == 16384

    norm = normalize_gemini_request(cont, model)
    assert norm.generation_config_overrides["thinking_config"] == [1, None, None, 1]

    # prepare() must NOT re-inject member prompt or re-attach wrap tool
    reprepared, remode = w.prepare(cont, model, stream=True, prefs=prefs)
    assert remode == "native"
    assert reprepared.tools is None
    assert str(reprepared.model_dump()).count(secret_pref) == 1

    # Privacy check: no user/model text in logs
    assert "SYNTHETIC_USER_QUESTION" not in caplog.text
    assert "SYNTHETIC_PARTIAL_MODEL_TEXT_" not in caplog.text
    assert secret_pref not in caplog.text


def test_build_continuation_request_without_config_and_with_wire_list_and_mcp_tools():
    # No generationConfig at all
    bare = request(contents=[{"role": "user", "parts": [{"text": "hello"}]}])
    before_bare = bare.model_dump()
    cont_bare = w.build_continuation_request(bare, "p" * 120, "models/gemini-3.8-flash")
    assert bare.model_dump() == before_bare
    assert cont_bare.generationConfig.thinkingConfig == {"thinkingLevel": "LOW"}
    assert cont_bare.familyComplete is False
    norm_bare = normalize_gemini_request(cont_bare, "gemini-3.8-flash")
    assert norm_bare.generation_config_overrides["thinking_config"] == [1, None, None, 1]

    # Wire list thinkingConfig is replaced cleanly without mutating original
    wire_req = request(
        generationConfig={"thinkingConfig": [1, None, None, 3], "temperature": 0.3},
        tools=[{"functionDeclarations": [{"name": "client_tool"}]}],
    )
    before_wire = wire_req.model_dump()
    cont_wire = w.build_continuation_request(wire_req, "p" * 120, MODEL)
    assert wire_req.model_dump() == before_wire
    assert cont_wire.generationConfig.thinkingConfig == {"thinkingLevel": "LOW"}
    assert cont_wire.generationConfig.temperature == 0.3
    # Non-wrap client MCP tools are preserved
    assert cont_wire.tools is not None
    assert cont_wire.tools[0].functionDeclarations[0]["name"] == "client_tool"


def test_trim_continuation_overlap():
    acc = "前文铺垫" + "x" * 300 + "第一句话已经说完，这是重叠尾巴。"
    # Exact overlap >= 4 chars
    assert w.trim_continuation_overlap(acc, "这是重叠尾巴。接下来是新内容。") == "接下来是新内容。"
    # Overlap older than 240 chars window must NOT match
    assert w.trim_continuation_overlap(acc, "前文铺垫新增内容") == "前文铺垫新增内容"
    # Overlap < 4 chars (1..3 chars) must NOT trim
    assert w.trim_continuation_overlap("结尾尾巴。", "尾巴。新") == "尾巴。新"
    assert w.trim_continuation_overlap("abcde", "cdeXYZ") == "cdeXYZ"
    assert w.trim_continuation_overlap("abcdef", "cdefXYZ") == "XYZ"
    # Leading whitespace before unambiguous >=4 char overlap
    assert w.trim_continuation_overlap("Hello world.", "\n\nworld. Next") == " Next"
    assert w.trim_continuation_overlap("Hello world.", "  world. Next") == " Next"
    # Leading whitespace with NO overlap is preserved untouched
    assert w.trim_continuation_overlap("Hello world.", "\n\nNew paragraph.") == "\n\nNew paragraph."
    # Exact match with leading newline keeps exact longest match
    assert w.trim_continuation_overlap("line1\nline2", "\nline2\nline3") == "\nline3"
    # Empty inputs
    assert w.trim_continuation_overlap("", "incoming") == "incoming"
    assert w.trim_continuation_overlap("accumulated", "") == ""


def test_continuation_overlap_filter_streaming_and_flush():
    acc = "开头内容。" + "这里是正好重叠的片段内容！"
    flt = w.ContinuationOverlapFilter(acc)
    # Chunked streaming across 200-char boundary
    c1 = "这里是正好重叠的片段内容！" + "A" * 100
    c2 = "B" * 120
    c3 = "PASS_THROUGH_ZERO_COPY"
    assert flt.feed("") == ""
    assert flt.feed(c1) == ""
    out2 = flt.feed(c2)
    assert out2 == ("A" * 100 + "B" * 120)
    assert flt.feed(c3) is c3
    assert flt.flush() == ""

    # Short continuation (<200 chars) released on flush()
    short_flt = w.ContinuationOverlapFilter(acc)
    assert short_flt.feed("这里是正好重叠的") == ""
    assert short_flt.feed("片段内容！短结尾") == ""
    assert short_flt.flush() == "短结尾"
    assert short_flt.flush() == ""

    # Exact 200 chars emits immediately without needing flush()
    exact_flt = w.ContinuationOverlapFilter("12345678")
    payload = "5678" + "Z" * 196
    assert len(payload) == 200
    assert exact_flt.feed(payload) == "Z" * 196
    assert exact_flt.flush() == ""

    # Empty accumulated passes through immediately
    empty_flt = w.ContinuationOverlapFilter("")
    chunk = "abc"
    assert empty_flt.feed(chunk) is chunk
    assert empty_flt.flush() == ""


def test_merge_continuation_usage():
    u1 = {
        "prompt_tokens": 100,
        "completion_tokens": 50,
        "total_tokens": 150,
        "cached_tokens": 20,
        "completion_tokens_details": {"reasoning_tokens": 30, "visible_tokens": 20},
    }
    u2 = {
        "prompt_tokens": 160,
        "completion_tokens": 40,
        "total_tokens": 200,
        "cached_tokens": 10,
        "completion_tokens_details": {"reasoning_tokens": 5, "visible_tokens": 35},
    }
    merged = w.merge_continuation_usage(u1, u2)
    assert merged == {
        "prompt_tokens": 260,
        "completion_tokens": 90,
        "total_tokens": 350,
        "cached_tokens": 30,
        "completion_tokens_details": {"reasoning_tokens": 35, "visible_tokens": 55},
    }
    assert u1["prompt_tokens"] == 100
    assert u2["prompt_tokens"] == 160
    assert w.merge_continuation_usage(None, u2) == u2
    assert w.merge_continuation_usage(u1, None) == u1
    assert w.merge_continuation_usage(None, None) is None


@pytest.mark.asyncio
async def test_buffer_plain_text_partial_sink_and_mark_partial_timeout(caplog):
    from types import SimpleNamespace

    from aistudio_api.family.usage import current_usage

    caplog.set_level("INFO", logger=w.__name__)
    buf = w.Buffer()
    buf.plain.extend(["seg1-", "seg2"])
    assert buf.plain_text() == "seg1-seg2"

    # Backward-compatible 2-arg complete_events
    assert await collect(("body", "ok"), ("finish_reason", 1), mode="buffer") == [
        ("body", "ok"),
        ("finish_reason", 1),
    ]

    # partial_sink captures accumulated plain text in buffer mode even on missing_finish
    sink: list[str] = []

    async def interrupted_buffer():
        yield "thinking", "hidden"
        yield "body", "SYNTHETIC_CHUNK_ONE-"
        yield "body", "SYNTHETIC_CHUNK_TWO"

    with pytest.raises(w.DeliveryError) as exc:
        async for _ in w.complete_events(interrupted_buffer(), "buffer", partial_sink=sink):
            pass
    assert exc.value.status_code == 502
    assert "".join(sink) == "SYNTHETIC_CHUNK_ONE-SYNTHETIC_CHUNK_TWO"
    assert "SYNTHETIC_CHUNK_ONE" not in caplog.text
    assert "SYNTHETIC_CHUNK_TWO" not in caplog.text

    # partial_sink in native mode too
    native_sink: list[str] = []

    async def interrupted_native():
        yield "body", "part-A"
        yield "body", "part-B"

    with pytest.raises(w.DeliveryError):
        async for _ in w.complete_events(interrupted_native(), "native", partial_sink=native_sink):
            pass
    assert "".join(native_sink) == "part-Apart-B"

    # mark_partial_timeout sets active usage.delivery = "partial_timeout"
    w.mark_partial_timeout()  # safe no-op when no active usage
    fake_usage = SimpleNamespace(delivery="unconfirmed")
    tok = current_usage.set(fake_usage)
    try:
        w.mark_partial_timeout()
        assert fake_usage.delivery == "partial_timeout"
    finally:
        current_usage.reset(tok)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "media_part",
    [
        {"inlineData": {"mimeType": "image/png", "data": "AA=="}},
        {"fileData": {"mimeType": "image/png", "fileUri": "files/synthetic-img"}},
    ],
)
async def test_media_input_routes_to_buffer_and_blocks_truncated_stream(tmp_path, media_part):
    from aistudio_api.family.bindings import Bindings
    from aistudio_api.family.usage import Usage, current_usage

    req = request(
        familyComplete=True,
        contents=[
            {"role": "user", "parts": [media_part, {"text": "describe image"}]},
        ],
    )
    b = Bindings(tmp_path / "media_buffer.db")
    b.bind(1, 2, "acc-media")
    b.pause(1, False)
    try:
        with b.acquire(2) as binding:
            u = Usage(b.db, binding.version)
            tok = current_usage.set(u)
            try:
                u.start(MODEL, True, True)
                out1, mode1 = w.prepare(req, MODEL)
                out2, mode2 = w.prepare(out1, MODEL)
            finally:
                current_usage.reset(tok)
                u.close()
            assert mode1 == mode2 == "buffer"
            assert out2 is out1
            assert out1.tools is None and out2.tools is None
            assert out1.generationConfig.thinkingConfig == {"mode": 1}
            assert req.generationConfig is None
            assert b.db.execute(
                "SELECT mode, route_reason, has_tools FROM delivery_events WHERE request_id=?",
                (u.id,),
            ).fetchone() == ("buffer", "media_input", 0)

        # output_config must still stay on native even when media is present
        for cfg in ({"responseModalities": ["IMAGE"]}, {"responseMimeType": "application/json"}):
            cfg_req = request(
                familyComplete=True,
                generationConfig=cfg,
                contents=[{"role": "user", "parts": [media_part]}],
            )
            with b.acquire(2) as binding:
                u = Usage(b.db, binding.version)
                tok = current_usage.set(u)
                try:
                    u.start(MODEL, True, True)
                    cfg_out, cfg_mode = w.prepare(cfg_req, MODEL)
                finally:
                    current_usage.reset(tok)
                    u.close()
                assert cfg_mode == "native" and cfg_out.tools is None
                assert b.db.execute(
                    "SELECT mode, route_reason, has_tools FROM delivery_events WHERE request_id=?",
                    (u.id,),
                ).fetchone() == ("native", "output_config", 0)
    finally:
        b.close()

    emitted = []

    async def truncated():
        yield "body", "partial-before-drop"

    with pytest.raises(w.DeliveryError):
        async for ev in w.complete_events(truncated(), "buffer"):
            emitted.append(ev)
    assert emitted == []


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["wrap", "buffer"])
async def test_complete_events_streams_thinking_immediately_without_buffering_or_dup(mode):
    seen = []

    async def gen():
        yield "thinking", "step-1 "
        # Before body arrives, thinking MUST already be yielded
        yield "thinking", "step-2"
        if mode == "wrap":
            yield "tool_calls", [call("final-answer", "c1")]
        else:
            yield "body", "final-answer"
        yield "finish_reason", 1

    async for ev in w.complete_events(gen(), mode):
        seen.append(ev)

    thought_events = [v for k, v in seen if k == "thinking"]
    body_events = [v for k, v in seen if k == "body"]
    assert thought_events == ["step-1 ", "step-2"]
    assert "".join(body_events) == "final-answer"
    # Thoughts appear before buffered body
    first_thought_idx = next(i for i, (k, _) in enumerate(seen) if k == "thinking")
    first_body_idx = next(i for i, (k, _) in enumerate(seen) if k == "body")
    assert first_thought_idx < first_body_idx


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["wrap", "buffer"])
async def test_complete_events_preserves_streamed_thinking_even_if_truncated(mode):
    seen = []

    async def truncated_after_thinking():
        yield "thinking", "live-thought"
        yield "body", "unverified-partial"

    with pytest.raises(w.DeliveryError):
        async for ev in w.complete_events(truncated_after_thinking(), mode):
            seen.append(ev)
    assert seen == [("thinking", "live-thought")]


@pytest.mark.parametrize(
    "model",
    ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-helium"],
)
def test_ensure_thinking_summary_adds_mode_1_only_on_gemini4_omitted_cfg(model):
    req = request(familyComplete=False)
    out, mode = w.prepare(req, model)
    assert mode == "native"
    assert req.generationConfig is None
    assert out.generationConfig.thinkingConfig == {"mode": 1}
    # Idempotent
    out2, _ = w.prepare(out, model)
    assert out2 is out

    # Explicit thinkingLevel / thinkingBudget / reasoningEffort preserved untouched
    req_level = request(generationConfig={"thinkingConfig": {"thinkingLevel": "low"}})
    out_level, _ = w.prepare(req_level, model)
    assert out_level.generationConfig.thinkingConfig == {"thinkingLevel": "low"}

    req_budget = request(generationConfig={"thinkingConfig": {"thinkingBudget": 1024}})
    out_budget, _ = w.prepare(req_budget, model)
    assert out_budget.generationConfig.thinkingConfig == {"thinkingBudget": 1024}

    req_eff = request(reasoningEffort="low")
    out_eff, _ = w.prepare(req_eff, model)
    assert out_eff.generationConfig is None

    # Empty dict gets mode=1 without mutating input
    req_empty = request(generationConfig={"thinkingConfig": {}, "temperature": 0.6})
    out_empty, _ = w.prepare(req_empty, model)
    assert out_empty.generationConfig.thinkingConfig == {"mode": 1}
    assert out_empty.generationConfig.temperature == 0.6
    assert req_empty.generationConfig.thinkingConfig == {}

    # includeThoughts=False or non-text output config untouched
    req_off = request(generationConfig={"thinkingConfig": {"includeThoughts": False}})
    out_off, _ = w.prepare(req_off, model)
    assert out_off.generationConfig.thinkingConfig == {"includeThoughts": False}

    req_json = request(generationConfig={"responseMimeType": "application/json"})
    out_json, _ = w.prepare(req_json, model)
    assert out_json.generationConfig.thinkingConfig is None


def test_ensure_thinking_summary_skips_flash():
    req = request(familyComplete=False)
    out, _ = w.prepare(req, "gemini-3.8-flash")
    assert out.generationConfig is None



@pytest.mark.asyncio
@pytest.mark.parametrize(
    "contents",
    [
        [
            {"role": "user", "parts": [{"text": "first"}]},
            {"role": "model", "parts": [{"thoughtSignature": "sig-only"}]},
            {"role": "user", "parts": [{"text": "follow up"}]},
        ],
        [
            {"role": "user", "parts": [{"text": "run tool"}]},
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "1"}}]},
            {
                "role": "tool",
                "parts": [{"functionResponse": {"name": "lookup", "id": "1", "response": {"ok": True}}}],
            },
            {"role": "user", "parts": [{"text": "summarize"}]},
        ],
    ],
)
async def test_history_routes_to_buffer_and_blocks_truncated_stream(tmp_path, contents):
    from aistudio_api.family.bindings import Bindings
    from aistudio_api.family.usage import Usage, current_usage

    req = request(familyComplete=True, contents=contents)
    b = Bindings(tmp_path / "history_buffer.db")
    b.bind(1, 2, "acc-history")
    b.pause(1, False)
    try:
        with b.acquire(2) as binding:
            u = Usage(b.db, binding.version)
            tok = current_usage.set(u)
            try:
                u.start(MODEL, True, True)
                out1, mode1 = w.prepare(req, MODEL)
                out2, mode2 = w.prepare(out1, MODEL)
            finally:
                current_usage.reset(tok)
                u.close()
            assert mode1 == mode2 == "buffer"
            assert out2 is out1
            assert out1.tools is None and out2.tools is None
            assert out1.generationConfig.thinkingConfig == {"mode": 1}
            assert req.generationConfig is None
            assert b.db.execute(
                "SELECT mode, route_reason, has_tools FROM delivery_events WHERE request_id=?",
                (u.id,),
            ).fetchone() == ("buffer", "history", 0)
    finally:
        b.close()

    emitted = []

    async def truncated():
        yield "body", "partial-history-text"

    with pytest.raises(w.DeliveryError):
        async for ev in w.complete_events(truncated(), "buffer"):
            emitted.append(ev)
    assert emitted == []


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["wrap", "buffer"])
async def test_complete_events_streams_thinking_immediately_without_buffering_or_dup(mode):
    seen = []

    async def gen():
        yield "thinking", "step-1 "
        # Before body arrives, thinking MUST already be yielded
        yield "thinking", "step-2"
        if mode == "wrap":
            yield "tool_calls", [call("final-answer", "c1")]
        else:
            yield "body", "final-answer"
        yield "finish_reason", 1

    async for ev in w.complete_events(gen(), mode):
        seen.append(ev)

    thought_events = [v for k, v in seen if k == "thinking"]
    body_events = [v for k, v in seen if k == "body"]
    assert thought_events == ["step-1 ", "step-2"]
    assert "".join(body_events) == "final-answer"
    # Thoughts appear before buffered body
    first_thought_idx = next(i for i, (k, _) in enumerate(seen) if k == "thinking")
    first_body_idx = next(i for i, (k, _) in enumerate(seen) if k == "body")
    assert first_thought_idx < first_body_idx


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["wrap", "buffer"])
async def test_complete_events_preserves_streamed_thinking_even_if_truncated(mode):
    seen = []

    async def truncated_after_thinking():
        yield "thinking", "live-thought"
        yield "body", "unverified-partial"

    with pytest.raises(w.DeliveryError):
        async for ev in w.complete_events(truncated_after_thinking(), mode):
            seen.append(ev)
    assert seen == [("thinking", "live-thought")]


@pytest.mark.parametrize(
    "model",
    ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-helium"],
)
def test_ensure_thinking_summary_adds_mode_1_only_on_gemini4_omitted_cfg(model):
    req = request(familyComplete=False)
    out, mode = w.prepare(req, model)
    assert mode == "native"
    assert req.generationConfig is None
    assert out.generationConfig.thinkingConfig == {"mode": 1}
    # Idempotent
    out2, _ = w.prepare(out, model)
    assert out2 is out

    # Explicit thinkingLevel / thinkingBudget / reasoningEffort preserved untouched
    req_level = request(generationConfig={"thinkingConfig": {"thinkingLevel": "low"}})
    out_level, _ = w.prepare(req_level, model)
    assert out_level.generationConfig.thinkingConfig == {"thinkingLevel": "low"}

    req_budget = request(generationConfig={"thinkingConfig": {"thinkingBudget": 1024}})
    out_budget, _ = w.prepare(req_budget, model)
    assert out_budget.generationConfig.thinkingConfig == {"thinkingBudget": 1024}

    req_eff = request(reasoningEffort="low")
    out_eff, _ = w.prepare(req_eff, model)
    assert out_eff.generationConfig is None

    # Empty dict gets mode=1 without mutating input
    req_empty = request(generationConfig={"thinkingConfig": {}, "temperature": 0.6})
    out_empty, _ = w.prepare(req_empty, model)
    assert out_empty.generationConfig.thinkingConfig == {"mode": 1}
    assert out_empty.generationConfig.temperature == 0.6
    assert req_empty.generationConfig.thinkingConfig == {}

    # includeThoughts=False or non-text output config untouched
    req_off = request(generationConfig={"thinkingConfig": {"includeThoughts": False}})
    out_off, _ = w.prepare(req_off, model)
    assert out_off.generationConfig.thinkingConfig == {"includeThoughts": False}

    req_json = request(generationConfig={"responseMimeType": "application/json"})
    out_json, _ = w.prepare(req_json, model)
    assert out_json.generationConfig.thinkingConfig is None


def test_ensure_thinking_summary_skips_flash():
    req = request(familyComplete=False)
    out, _ = w.prepare(req, "gemini-3.8-flash")
    assert out.generationConfig is None
