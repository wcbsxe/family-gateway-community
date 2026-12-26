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
    assert mode == "buffer" and out is req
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
    assert w.prepare(req, model) == (req, "native")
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
    assert out is req and mode == "buffer"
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
    assert out is req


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
    assert w.prepare(good, MODEL)[0] is good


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
    assert media_mode == "native" and media_out.tools is None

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
    assert tr_mode == "native" and tr_out.tools is None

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
