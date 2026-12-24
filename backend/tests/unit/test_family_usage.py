"""Per-dispatch accounting with synthetic counters only."""

import pytest

from aistudio_api.family.bindings import Bindings
from aistudio_api.family.sessions import Family
from aistudio_api.family.usage import Usage, current_usage, dispatch
from aistudio_api.infrastructure.gateway.session import (
    COUNT_TOKENS_URL,
    GENERATE_CONTENT_URL,
)


@pytest.fixture
def ledger(tmp_path):
    bindings = Bindings(tmp_path / "test.db")
    bindings.bind(1, 42, "pro", shared=True)
    bindings.pause(1, False)
    with bindings.acquire(42) as binding:
        rec = Usage(bindings.db, binding.version)
    token = current_usage.set(rec)
    rec.start("models/gemini-4-hydrogen", True, True)
    try:
        yield bindings, rec
    finally:
        current_usage.reset(token)
        bindings.close()


def test_continuation_and_history(ledger):
    b, u = ledger
    for n, p, o in [(1, 45044, 32768), (2, 77813, 12876)]:
        u.round = n
        dispatch(COUNT_TOKENS_URL)
        dispatch(GENERATE_CONTENT_URL)
        u.counts = {"prompt_tokens": 1, "completion_tokens": 2}
        u.counts = {
            "prompt_tokens": p,
            "completion_tokens": o,
            "cached_tokens": 10,
            "completion_tokens_details": {"reasoning_tokens": 20},
        }
        u.finish("reported")
        u.finish("reported")
    u.close()
    b.pause(1)
    b.bind(1, 42, "ultra")
    assert (
        b.db.execute("""select member,account,model,count(*),sum(input_tokens+output_tokens),
        sum(cached_tokens),sum(thinking_tokens),max(round),max(retry) from usage_by_attempt group by member,account,model""").fetchall()
        == [(42, "pro", "gemini-4-hydrogen", 2, 168501, 20, 40, 2, 0)]
    )


def test_retry_and_disconnect(ledger):
    b, u = ledger
    u.round = 1
    dispatch(GENERATE_CONTENT_URL)
    dispatch(GENERATE_CONTENT_URL)
    u.counts = {"prompt_tokens": 100}
    u.close()
    assert b.db.execute(
        "select retry,state,input_tokens,output_tokens from attempts order by seq"
    ).fetchall() == [(0, "unknown", None, None), (1, "unknown", 100, None)]


def test_not_sent(ledger):
    b, u = ledger
    u.close()
    assert b.db.execute("select state from requests").fetchall() == [("not_sent",)]
    assert not b.db.execute("select * from attempts").fetchall()


@pytest.mark.asyncio
async def test_restart(ledger, tmp_path):
    b, u = ledger
    u.round = 1
    dispatch(GENERATE_CONTENT_URL)
    b.close()
    f = Family(tmp_path / "test.db", "fixture", None)
    assert f.bindings.db.execute("select state from requests").fetchone() == (
        "interrupted",
    )
    assert f.bindings.db.execute("select state from attempts").fetchone() == (
        "unknown",
    )
    await f.close()


def test_wal_reader_and_online_backup(ledger, tmp_path):
    import sqlite3
    from contextlib import closing

    b, u = ledger
    path = tmp_path / "test.db"
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as reader:
        assert reader.execute("PRAGMA journal_mode").fetchone() == ("wal",)
        reader.execute("BEGIN")
        assert reader.execute("SELECT count(*) FROM attempts").fetchone() == (0,)
        u.round = 1
        u.dispatch()
        u.counts = {"prompt_tokens": 10, "completion_tokens": 40}
        u.finish("reported")
        u.close()
        assert reader.execute("SELECT count(*) FROM attempts").fetchone() == (0,)
        with closing(sqlite3.connect(tmp_path / "backup.db")) as backup:
            b.db.backup(backup)
            assert backup.execute(
                "SELECT state,input_tokens+output_tokens FROM attempts"
            ).fetchall() == [("reported", 50)]


def test_busy_writer_no_phantom_dispatch(ledger, tmp_path, caplog):
    import sqlite3
    from contextlib import closing

    from fastapi import HTTPException

    b, u = ledger
    other = Usage(b.db, u.binding)
    u.round = 1
    with closing(sqlite3.connect(tmp_path / "test.db")) as lock:
        lock.execute("BEGIN IMMEDIATE")
        with pytest.raises(HTTPException) as err:
            other.start("test", False, False)
        assert err.value.status_code == 503 and not other.started
        with pytest.raises(HTTPException):
            u.dispatch()
        assert not u.pending and u.seq == 0 and u.retry == -1
        assert "SQLITE_BUSY" in caplog.text
        lock.rollback()
        u.dispatch()
        u.counts = {"prompt_tokens": 1, "completion_tokens": 2}
        lock.execute("BEGIN IMMEDIATE")
        u.finish("reported")
        assert u.pending
    u.close()
    assert b.db.execute("SELECT seq,retry,state FROM attempts").fetchall() == [
        (1, 0, "reported")
    ]


def test_estimate_wire_input_tokens_and_persistence(ledger):
    import json

    from aistudio_api.family.usage import estimate_wire_input_tokens

    assert estimate_wire_input_tokens(None) is None
    assert estimate_wire_input_tokens("") is None
    assert estimate_wire_input_tokens("   ") is None
    assert estimate_wire_input_tokens("[]") is None

    # English + Chinese text
    en_body = json.dumps({"contents": [{"parts": [{"text": "a" * 400}]}]})
    assert estimate_wire_input_tokens(en_body) == 100
    zh_body = json.dumps({"contents": [{"parts": [{"text": "你好世界" * 50}]}]})
    # 200 CJK chars -> 600 UTF-8 bytes -> 150 tokens
    assert estimate_wire_input_tokens(zh_body) == 150

    # REST inlineData / fileData media should be counted as fixed ~258 tokens per media part
    fake_b64 = "A" * 40000
    media_body = json.dumps(
        {
            "contents": [
                {
                    "parts": [
                        {"text": "hi"},
                        {"inlineData": {"mimeType": "image/png", "data": fake_b64}},
                    ]
                }
            ]
        }
    )
    assert estimate_wire_input_tokens(media_body) == 259
    file_body = json.dumps(
        {
            "contents": [
                {
                    "parts": [
                        {"text": "hi"},
                        {"fileData": {"mimeType": "image/png", "fileUri": "files/abc"}},
                    ]
                }
            ]
        }
    )
    assert estimate_wire_input_tokens(file_body) == 259

    # Malformed non-JSON string falls back to byte estimate
    assert estimate_wire_input_tokens("raw text") == 2

    # Only truly zero-receipt unknown attempts persist into attempt_estimates
    b, u = ledger
    # 1. reported -> NO estimate row
    u.round = 1
    dispatch(GENERATE_CONTENT_URL, en_body)
    u.counts = {"prompt_tokens": 10, "completion_tokens": 2}
    u.finish("reported")
    # 2. partial unknown -> NO estimate row
    dispatch(GENERATE_CONTENT_URL, en_body)
    u.counts = {"prompt_tokens": 50}
    u.finish("unknown")
    # 3. zero-receipt unknown -> HAS estimate row
    dispatch(GENERATE_CONTENT_URL, zh_body)
    u.outcome = "overloaded"
    u.finish("unknown")
    u.close()
    assert b.db.execute(
        "SELECT seq, est_input_tokens FROM attempt_estimates ORDER BY seq"
    ).fetchall() == [(3, 150)]


@pytest.mark.asyncio
async def test_streaming_transport_propagates_ledger_error(ledger, monkeypatch):
    from types import SimpleNamespace

    from aistudio_api.family.usage import UsageLedgerError
    from aistudio_api.infrastructure.gateway.transport import HTTPStreamTransport

    _b, u = ledger
    u.round = 1

    def block():
        raise UsageLedgerError(503, "ledger blocked")

    u._before_dispatch = block

    # HTTP streaming branch
    t_http = HTTPStreamTransport(use_ipc=False)
    fake_client = SimpleNamespace(
        build_request=lambda *a, **kw: object(),
        send=lambda *a, **kw: (_ for _ in ()).throw(AssertionError("must not send")),
        is_closed=False,
    )

    async def fake_get_client():
        return fake_client

    monkeypatch.setattr(t_http, "_get_client", fake_get_client)
    with pytest.raises(UsageLedgerError):
        async for _ in t_http.send_streaming_request(
            url=GENERATE_CONTENT_URL,
            headers={},
            body="[]",
            cookies={"SID": "mock"},
            auth_user="0",
        ):
            pass
    assert t_http._inflight.get(id(fake_client), 0) == 0

    # IPC streaming branch
    class FakeIPC:
        def stream_request(self, *_a, **_kw):
            raise AssertionError("must not call IPC stream_request")

    t_ipc = HTTPStreamTransport(use_ipc=True, ipc_process=FakeIPC())
    monkeypatch.setattr(
        "aistudio_api.infrastructure.gateway.transport.calculate_sapisid_hash",
        lambda *_a, **_kw: "hash",
    )
    monkeypatch.setattr(
        t_ipc, "_resolve_ipc_process", lambda *_a, **_kw: FakeIPC()
    )
    with pytest.raises(UsageLedgerError):
        async for _ in t_ipc.send_streaming_request(
            url=GENERATE_CONTENT_URL,
            headers={},
            body="[]",
            cookies={"SID": "mock", "SAPISID": "mock"},
            auth_user="0",
        ):
            pass


@pytest.mark.asyncio
async def test_native_stream_suppresses_keepalive_before_first_chunk(monkeypatch):
    """Item 6: native mode must not emit : keepalive before first real payload chunk."""
    import json
    from types import SimpleNamespace

    from aistudio_api.api.schemas import GeminiGenerateContentRequest
    from aistudio_api.application import api_service_gemini as svc
    from aistudio_api.domain.errors import RequestError

    # Case 1: keepalive arrives before late 503 -> must preserve HTTP 503 JSONResponse
    async def keepalive_then_503(_events):
        yield ("_keepalive", None)
        raise RequestError(503, "high demand")

    async def fake_stream_gen(**_kw):
        if False:
            yield

    async def fake_prepare(*_a, **_kw):
        return SimpleNamespace(ctx=None, strict_finish=False)

    async def fake_ensure(*_a, **_kw):
        return None

    fake_client = SimpleNamespace(stream_generate_content=fake_stream_gen)
    monkeypatch.setattr(svc, "iter_events_with_keepalive", keepalive_then_503)
    monkeypatch.setattr(svc, "prepare_content_request", fake_prepare)
    monkeypatch.setattr(svc, "ensure_active_account", fake_ensure)
    monkeypatch.setattr(svc, "request_account", lambda *_a, **_kw: None)
    monkeypatch.setattr(svc, "request_context_snapshot", lambda *_a, **_kw: None)
    monkeypatch.setattr(svc, "record_request_rotator_event", lambda *_a, **_kw: None)
    monkeypatch.setattr(svc, "_effective_max_retries", lambda: 1)

    req = GeminiGenerateContentRequest(
        contents=[{"role": "user", "parts": [{"text": "hello"}]}]
    )
    resp = svc._build_gemini_streaming_response(
        client=fake_client, req=req, model_path="gemini-3.8-flash", mode="native"
    )
    messages = []

    async def send(msg):
        messages.append(msg)

    await resp.stream_response(send)
    assert messages[0]["status"] == 503
    body = json.loads(messages[1]["body"].decode("utf-8"))
    assert body["error"]["code"] == 503

    # Case 2: keepalive AFTER real payload chunk -> still emitted as SSE comment
    async def chunk_then_keepalive(_events):
        yield ("body", "hi")
        yield ("_keepalive", None)
        yield ("finish_reason", 1)
        yield ("done", None)

    monkeypatch.setattr(svc, "iter_events_with_keepalive", chunk_then_keepalive)
    resp2 = svc._build_gemini_streaming_response(
        client=fake_client, req=req, model_path="gemini-3.8-flash", mode="native"
    )
    messages2 = []

    async def send2(msg):
        messages2.append(msg)

    await resp2.stream_response(send2)
    assert messages2[0]["status"] == 200
    stream_text = b"".join(m.get("body", b"") for m in messages2[1:]).decode("utf-8")
    assert ": keepalive\n\n" in stream_text


def test_estimate_wire_request_body_structure_and_exclusions():
    """Finding 2: real encode_request_body structure-aware estimation without text/media confusion or signatures."""
    import base64

    from aistudio_api.family.usage import estimate_wire_input_tokens
    from aistudio_api.infrastructure.gateway.wire_codec import encode_request_body
    from aistudio_api.infrastructure.gateway.wire_types import (
        AistudioContent,
        AistudioPart,
    )

    # 1. Pure 350,000-byte alphanumeric string must NOT be misclassified as media
    long_text = "ABCDefghij1234" * 25000
    assert len(long_text.encode("utf-8")) == 350_000
    body_long = encode_request_body(model="gemini-4-hydrogen", prompt=long_text)
    assert estimate_wire_input_tokens(body_long) == 87_500

    # 2. Snapshot signature must NOT affect estimate
    fake_sig = base64.b64encode(b"\xab\xcd\xef" * 200).decode("ascii")
    assert len(fake_sig) == 800
    body_no_snap = encode_request_body(model="gemini-4-hydrogen", prompt="ok")
    body_with_snap = encode_request_body(
        model="gemini-4-hydrogen", prompt="ok", snapshot=fake_sig
    )
    assert estimate_wire_input_tokens(body_no_snap) == 1
    assert estimate_wire_input_tokens(body_with_snap) == estimate_wire_input_tokens(
        body_no_snap
    )

    # 3. thought_signature on part must NOT affect estimate
    body_with_tsig = encode_request_body(
        model="gemini-4-hydrogen",
        contents=[
            AistudioContent(
                role="user",
                parts=[AistudioPart(text="ok", thought_signature=fake_sig)],
            )
        ],
    )
    assert estimate_wire_input_tokens(body_with_tsig) == estimate_wire_input_tokens(
        body_no_snap
    )

    # 4. Inline images add exactly 258 tokens each regardless of base64 byte size
    fake_img = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * 30000).decode("ascii")
    body_text_hi = encode_request_body(model="gemini-4-hydrogen", prompt="hi")
    body_1_img = encode_request_body(
        model="gemini-4-hydrogen", prompt="hi", images=[("image/png", fake_img)]
    )
    body_2_img = encode_request_body(
        model="gemini-4-hydrogen",
        prompt="hi",
        images=[("image/png", fake_img), ("image/png", fake_img)],
    )
    base_hi = estimate_wire_input_tokens(body_text_hi)
    assert base_hi == 1
    assert estimate_wire_input_tokens(body_1_img) == base_hi + 258
    assert estimate_wire_input_tokens(body_2_img) == base_hi + 516

    # 5. system_instruction and tools are counted
    body_sys_tools = encode_request_body(
        model="gemini-4-hydrogen",
        prompt="ok",
        system_instruction="system prompt text",
        tools=[[None, [["my_tool", "does something useful"]]]],
    )
    assert estimate_wire_input_tokens(body_sys_tools) > estimate_wire_input_tokens(
        body_no_snap
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stream", "case", "expected_outcome", "expect_estimated"),
    [
        (True, "minute_429", "rate_limited", False),
        (False, "minute_429", "rate_limited", False),
        (True, "daily_429", "daily_request", False),
        (False, "daily_429", "daily_request", False),
        (True, "err_503", "overloaded", True),
        (True, "err_504", "timeout", True),
    ],
)
async def test_real_error_path_delayed_429_vs_503_504(
    tmp_path, monkeypatch, stream, case, expected_outcome, expect_estimated
):
    """Finding 1: delayed 429 through real handle_attempt_exception must NOT enter unknown estimate."""
    import json
    from types import SimpleNamespace

    from fastapi import HTTPException

    from aistudio_api.api.schemas import GeminiGenerateContentRequest
    from aistudio_api.application import (
        account_rotator as rot_mod,
        api_service_gemini as svc,
        retry_executor as retry_mod,
    )
    from aistudio_api.domain.errors import (
        QuotaErrorInfo,
        RequestError,
        UsageLimitExceeded,
    )
    from aistudio_api.family import usage as usage_mod
    from aistudio_api.family.quota_pools import QuotaPools, Reference
    from aistudio_api.family.quota_status import quota_status
    from aistudio_api.family.usage_summary import usage_summary
    from aistudio_api.infrastructure.gateway.wire_codec import encode_request_body

    db_path = tmp_path / "errpath.db"
    bindings = Bindings(db_path)
    bindings.bind(1, 2, "acct-1", shared=False)
    bindings.pause(1, False)

    model = "gemini-4-neon"
    wire_body = encode_request_body(model=model, prompt="hello world " * 400)
    expected_est = usage_mod.estimate_wire_input_tokens(wire_body)
    assert expected_est and expected_est > 1000

    # Controlled nanosecond clock advancing 11s between dispatch and finish
    fake_ns = [1_000_000_000_000_000_000]
    monkeypatch.setattr(usage_mod.time, "time_ns", lambda: fake_ns[0])

    # Real AccountStats tracking cooldowns and calling usage.daily_limit for daily 429
    stats = rot_mod.AccountStats("acct-1")
    recorded_events = []

    def fake_record_event(event_type, model=None, request_ctx=None, daily=False, quota_info=None, **_kw):
        recorded_events.append((event_type, daily))
        if event_type == "rate_limited":
            stats.record_rate_limited(model, daily=daily, quota_info=quota_info)

    async def no_switch(**_kw):
        return False

    monkeypatch.setattr(svc, "record_request_rotator_event", fake_record_event)
    monkeypatch.setattr(retry_mod, "record_request_rotator_event", fake_record_event)
    monkeypatch.setattr(retry_mod, "record_call_history", lambda **_kw: None)
    monkeypatch.setattr(retry_mod, "active_account_cooldown_remaining", lambda *_a, **_kw: 0.0)
    monkeypatch.setattr(retry_mod.account_orchestrator, "try_switch_account", no_switch)
    monkeypatch.setattr(svc, "try_switch_account", no_switch)
    monkeypatch.setattr(svc, "ensure_active_account", lambda *_a, **_kw: _async_noop(None))
    monkeypatch.setattr(svc, "request_account", lambda *_a, **_kw: (None, "acct-1"))
    monkeypatch.setattr(svc, "request_context_snapshot", lambda *_a, **_kw: None)
    monkeypatch.setattr(svc, "prepare_content_request", lambda *_a, **_kw: _async_noop(SimpleNamespace(ctx=None, strict_finish=False)))
    monkeypatch.setattr(svc, "_effective_max_retries", lambda: 1)

    def make_exc():
        if case == "minute_429":
            return UsageLimitExceeded(
                "Quota exceeded per minute. Please retry in 30s.",
                quota_info=QuotaErrorInfo(unit="minute", dimension="request", is_daily=False, retry_after_seconds=30.0),
            )
        if case == "daily_429":
            return UsageLimitExceeded(
                "Quota exceeded per day.",
                quota_info=QuotaErrorInfo(unit="day", dimension="request", is_daily=True),
            )
        if case == "err_503":
            return RequestError(503, "high demand")
        return RequestError(504, "upstream timeout")

    async def fake_stream_gen(**_kw):
        usage_mod.current_usage.get().round = 1
        usage_mod.dispatch(GENERATE_CONTENT_URL, wire_body)
        fake_ns[0] += 11_000_000_000
        raise make_exc()
        yield  # pragma: no cover

    async def fake_gen(**_kw):
        usage_mod.current_usage.get().round = 1
        usage_mod.dispatch(GENERATE_CONTENT_URL, wire_body)
        fake_ns[0] += 11_000_000_000
        raise make_exc()

    fake_client = SimpleNamespace(
        stream_generate_content=fake_stream_gen,
        generate_content=fake_gen,
    )
    req = GeminiGenerateContentRequest(contents=[{"role": "user", "parts": [{"text": "hello"}]}])

    with bindings.acquire(2) as b:
        rec = Usage(bindings.db, b.version)
        tok = current_usage.set(rec)
        try:
            rec.start(model, stream, False)
            if stream:
                resp = svc._build_gemini_streaming_response(
                    client=fake_client, req=req, model_path=model, mode="native"
                )
                msgs = []

                async def send(msg):
                    msgs.append(msg)

                await resp.stream_response(send)
                expected_http = 429 if "429" in case else (503 if case == "err_503" else 504)
                assert msgs[0]["status"] == expected_http
                assert json.loads(msgs[1]["body"].decode("utf-8"))["error"]["code"] == expected_http
            else:
                with pytest.raises(HTTPException) as err_info:
                    await svc._do_generate_content(model, req, fake_client, "native")
                assert err_info.value.status_code == 429
        finally:
            current_usage.reset(tok)
            rec.close()

    assert bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 1
    assert bindings.db.execute("SELECT state FROM attempts").fetchone() == ("unknown",)
    assert bindings.db.execute("SELECT outcome FROM attempt_events").fetchone() == (expected_outcome,)
    if case == "daily_429":
        assert bindings.db.execute("SELECT count(*) FROM daily_limits").fetchone()[0] == 1

    now_ms = fake_ns[0] // 1_000_000
    summary = usage_summary(db_path, 2, 0, now_ms + 1000)["totals"]
    pools = QuotaPools.load()
    pools.references[model, "Pro"] = Reference(100, 1_000_000)
    with bindings.db:
        bindings.db.execute("BEGIN")
        q = quota_status(
            bindings.db, pools, 2, [model], now_ms, {"acct-1": "Pro"}, {"acct-1": {}}
        )["pools"][model]
    bindings.close()

    if expect_estimated:
        assert summary["estimated_unknown"] == 1
        assert summary["estimated_unknown_tokens"] == expected_est
        assert q["estimated_unknown"] == 1
        assert q["estimated_unknown_tokens"] == expected_est
        assert q["estimated_remaining"]["tokens"] == 1_000_000
        assert q["estimated_remaining"]["conservative_tokens"] == 1_000_000 - expected_est
    else:
        assert summary["estimated_unknown"] == 0
        assert summary["estimated_unknown_tokens"] == 0
        assert q["estimated_unknown"] == 0
        assert q["estimated_unknown_tokens"] == 0
        assert q["estimated_remaining"]["tokens"] == 1_000_000
        assert q["estimated_remaining"]["conservative_tokens"] == 1_000_000


async def _async_noop(value):
    return value
