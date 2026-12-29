"""Tests for per-member prefs (silent retry & prompt injection) and group switches."""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient

from aistudio_api.api.routes_family import router as family_router
from aistudio_api.api.schemas import GeminiGenerateContentRequest
from aistudio_api.api.state import runtime_state
from aistudio_api.application import response_wrapper as w, retry_executor
from aistudio_api.application.chat_service import normalize_gemini_request
from aistudio_api.application.error_classifier import classify_gemini_error_payload
from aistudio_api.domain.errors import (
    AuthError,
    RequestError,
    SessionExpiredError,
    TransportError,
    UsageLimitExceeded,
    classify_error,
)
from aistudio_api.family.bindings import Bindings
from aistudio_api.family.database import open_database
from aistudio_api.family.prefs import (
    MAX_INJECT_TEXT_CHARS,
    EffectivePrefs,
    FirstTokenRedrawState,
    SilentRetryState,
    first_timeout_max_redraws,
    get_effective_prefs,
    get_group_prefs,
    get_member_prefs,
    http_status_of,
    is_pre_dispatch_or_connect_error,
    member_prefs_payload,
    member_prefs_summary,
    set_group_prefs,
    set_member_prefs,
    stage_allowed,
)
from aistudio_api.family.request_guard import Limits, RequestGuard, current_guard
from aistudio_api.family.sessions import Route, current as family_route
from aistudio_api.family.usage import Usage, current_usage
from aistudio_api.infrastructure.account.account_store import AccountMeta
from aistudio_api.infrastructure.gateway.client import AIStudioClient, PreparedRequest
from aistudio_api.infrastructure.gateway.session import SessionContext
from aistudio_api.infrastructure.gateway.streaming import StreamingGateway

MODEL = "gemini-4-carbon"


def _req(**extra):
    return GeminiGenerateContentRequest.model_validate(
        {"contents": [{"role": "user", "parts": [{"text": "hello"}]}], **extra}
    )


def _setup_prod_db(tmp_path: Path):
    db_path = tmp_path / "family.db"
    db = open_database(db_path)
    bindings = Bindings(db_path)
    bindings.bind(1, 2, "acc_one", shared=False)
    bindings.pause(1, False)
    db.close()
    return db_path, bindings


def test_db_prefs_crud_validation_and_privacy(tmp_path: Path):
    db_path = tmp_path / "family.db"
    db = open_database(db_path)
    try:
        assert get_group_prefs(db).retry_enabled is True
        assert get_group_prefs(db).inject_enabled is True
        mp0 = get_member_prefs(db, 2)
        assert mp0.retry_mode == "off"
        assert mp0.inject_enabled is False
        assert mp0.inject_position == "user_tail"
        assert mp0.inject_skip_non_stream is True

        # Validation failures
        with pytest.raises(ValueError, match="重试档位无效"):
            set_member_prefs(
                db, 2, retry_mode="yolo", inject_enabled=False,
                inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
            )
        with pytest.raises(ValueError, match="注入位置无效"):
            set_member_prefs(
                db, 2, retry_mode="safe", inject_enabled=False,
                inject_position="middle", inject_text="", inject_skip_non_stream=True,
            )
        with pytest.raises(ValueError, match="空字符"):
            set_member_prefs(
                db, 2, retry_mode="safe", inject_enabled=False,
                inject_position="user_tail", inject_text="abc\x00def", inject_skip_non_stream=True,
            )
        with pytest.raises(ValueError, match=str(MAX_INJECT_TEXT_CHARS)):
            set_member_prefs(
                db, 2, retry_mode="safe", inject_enabled=False,
                inject_position="user_tail", inject_text="x" * (MAX_INJECT_TEXT_CHARS + 1),
                inject_skip_non_stream=True,
            )
        with pytest.raises(ValueError, match="先填写注入词"):
            set_member_prefs(
                db, 2, retry_mode="safe", inject_enabled=True,
                inject_position="user_tail", inject_text="   \n ", inject_skip_non_stream=True,
            )

        saved = set_member_prefs(
            db, 2, retry_mode="aggressive", inject_enabled=True,
            inject_position="system_suffix", inject_text="line1\r\nline2",
            inject_skip_non_stream=False,
        )
        assert saved.inject_text == "line1\nline2"

        summary = member_prefs_summary(saved)
        assert summary == {
            "retry_mode": "aggressive",
            "inject_enabled": True,
            "inject_position": "system_suffix",
            "inject_chars": len("line1\nline2"),
            "inject_skip_non_stream": False,
            "first_token_redraw_enabled": True,
            "auto_continue_enabled": False,
        }
        assert "inject_text" not in summary

        # Group master switch disables effective mode without erasing member config
        set_group_prefs(db, retry_enabled=False, inject_enabled=False)
        eff = get_effective_prefs(db, 2)
        assert eff.retry_mode == "off"
        assert eff.inject_enabled is False
        assert eff.group_retry_enabled is False
        assert eff.group_inject_enabled is False
        assert eff.first_token_redraw_enabled is True
        assert eff.auto_continue_enabled is False
        payload = member_prefs_payload(db, 2)
        assert payload["retry_mode"] == "aggressive"
        assert payload["inject_text"] == "line1\nline2"
        assert payload["group_retry_enabled"] is False
        assert payload["first_token_redraw_enabled"] is True
        assert payload["auto_continue_enabled"] is False
        assert payload["group_first_token_redraw_enabled"] is True
        assert payload["group_auto_continue_enabled"] is True
    finally:
        db.close()


@pytest.mark.parametrize("pos", ["user_tail", "system_suffix", "system_prefix"])
def test_prompt_injection_positions_and_privacy_log(pos: str, caplog):
    caplog.set_level("INFO", logger=w.__name__)
    secret_prompt = "SECRET_CUSTOM_DIRECTIVE_XYZ"
    prefs = EffectivePrefs(
        retry_mode="off",
        inject_enabled=True,
        inject_position=pos,
        inject_text=secret_prompt,
        inject_skip_non_stream=True,
        group_retry_enabled=True,
        group_inject_enabled=True,
    )
    req = _req(
        systemInstruction={"role": "user", "parts": [{"text": "base-sys"}]},
        contents=[{"role": "user", "parts": [{"text": "hi"}]}],
    )
    before = req.model_dump()
    out, _ = w.prepare(req, MODEL, stream=True, prefs=prefs)
    assert req.model_dump() == before
    assert secret_prompt not in caplog.text
    assert f"family_inject={pos} chars={len(secret_prompt)}" in caplog.text

    norm = normalize_gemini_request(out, MODEL)
    if pos == "user_tail":
        assert [p.text for p in out.contents[-1].parts] == ["hi", secret_prompt]
        assert [p.text for p in norm.contents[-1].parts] == ["hi", secret_prompt]
    elif pos == "system_suffix":
        assert [p.text for p in out.systemInstruction.parts] == ["base-sys", secret_prompt]
        assert [p.text for p in norm.system_instruction.parts] == ["base-sys", secret_prompt]
    else:
        assert [p.text for p in out.systemInstruction.parts] == [secret_prompt, "base-sys"]
        assert [p.text for p in norm.system_instruction.parts] == [secret_prompt, "base-sys"]


def test_prompt_injection_creates_system_instruction_and_skips_safely(caplog):
    caplog.set_level("INFO", logger=w.__name__)
    prefs = EffectivePrefs(
        retry_mode="off",
        inject_enabled=True,
        inject_position="system_suffix",
        inject_text="KEEP_TONE",
        inject_skip_non_stream=True,
        group_retry_enabled=True,
        group_inject_enabled=True,
    )
    req = _req()
    out, _ = w.prepare(req, MODEL, stream=True, prefs=prefs)
    assert out.systemInstruction is not None
    assert [p.text for p in out.systemInstruction.parts] == ["KEEP_TONE"]

    # Skip non-stream when inject_skip_non_stream=True
    assert w.prepare(req, MODEL, stream=False, prefs=prefs)[0] is req
    # Skip structured JSON output
    json_req = _req(generationConfig={"responseMimeType": "application/json"})
    assert w.prepare(json_req, MODEL, stream=True, prefs=prefs)[0] is json_req
    # Skip non-chat model (e.g. flash-lite verify probe)
    assert w.prepare(req, "gemini-3.5-flash-lite", stream=True, prefs=prefs)[0] is req

    # Skip trailing tool response turn for user_tail
    tail_prefs = EffectivePrefs(
        retry_mode="off",
        inject_enabled=True,
        inject_position="user_tail",
        inject_text="KEEP_TONE",
        inject_skip_non_stream=True,
        group_retry_enabled=True,
        group_inject_enabled=True,
    )
    tool_resp_req = _req(
        tools=[{"functionDeclarations": [{"name": "lookup"}]}],
        contents=[
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "1"}}]},
            {
                "role": "tool",
                "parts": [
                    {"functionResponse": {"name": "lookup", "id": "1", "response": {"ok": True}}}
                ],
            },
        ],
    )
    tool_out, _ = w.prepare(tool_resp_req, MODEL, stream=True, prefs=tail_prefs)
    assert tool_out.contents is tool_resp_req.contents
    assert tool_out.systemInstruction is None
    assert tool_out.generationConfig.thinkingConfig == {"mode": 1}

    # Still injects on streaming chat that declares tools
    tool_chat_req = _req(
        tools=[{"functionDeclarations": [{"name": "lookup"}]}],
        contents=[{"role": "user", "parts": [{"text": "hello"}]}],
    )
    out2, _ = w.prepare(tool_chat_req, MODEL, stream=True, prefs=tail_prefs)
    assert [p.text for p in out2.contents[-1].parts] == ["hello", "KEEP_TONE"]
    assert "KEEP_TONE" not in caplog.text


def test_silent_retry_state_machine_stages_and_hard_gates():
    # S0: pre-dispatch failure
    waa_err = TransportError("Local proof minting failed: timeout")
    assert is_pre_dispatch_or_connect_error(waa_err, dispatched_this_attempt=False)
    h2_lost = TransportError("Streaming request failed: http2: client connection lost")
    assert not is_pre_dispatch_or_connect_error(h2_lost, dispatched_this_attempt=True)

    # OFF mode never retries
    s_off = SilentRetryState()
    assert s_off.decide(
        waa_err, mode="off", dispatched_this_attempt=False, upstream_seen=False,
        client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=600,
    ) is None

    # SAFE mode: S0 x2, S1 x1, NO S2 503
    s_safe = SilentRetryState()
    assert s_safe.decide(
        waa_err, mode="safe", dispatched_this_attempt=False, upstream_seen=False,
        client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=600,
    ) == ("s0_connect", 1.5)
    assert s_safe.decide(
        waa_err, mode="safe", dispatched_this_attempt=False, upstream_seen=False,
        client_emitted=False, attempt=1, max_retries=5, remaining_budget_s=600,
    ) == ("s0_connect", 3.0)
    assert s_safe.decide(
        waa_err, mode="safe", dispatched_this_attempt=False, upstream_seen=False,
        client_emitted=False, attempt=2, max_retries=5, remaining_budget_s=600,
    ) is None
    assert s_safe.decide(
        h2_lost, mode="safe", dispatched_this_attempt=True, upstream_seen=False,
        client_emitted=False, attempt=2, max_retries=5, remaining_budget_s=600,
    ) == ("s1_blip", 2.0)
    assert s_safe.decide(
        h2_lost, mode="safe", dispatched_this_attempt=True, upstream_seen=False,
        client_emitted=False, attempt=3, max_retries=5, remaining_budget_s=600,
    ) is None
    # 503 NEVER retried in safe mode
    err_503 = RequestError(503, "This model is currently experiencing high demand.")
    assert s_safe.decide(
        err_503, mode="safe", dispatched_this_attempt=True, upstream_seen=False,
        client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=600,
    ) is None

    # AGGRESSIVE mode: S2 503 x2 with jitter
    s_agg = SilentRetryState()
    d1 = s_agg.decide(
        err_503, mode="aggressive", dispatched_this_attempt=True, upstream_seen=False,
        client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=600,
        rng=lambda _lo, _hi: 0.5,
    )
    assert d1 == ("s2_503", 10.5)
    d2 = s_agg.decide(
        err_503, mode="aggressive", dispatched_this_attempt=True, upstream_seen=False,
        client_emitted=False, attempt=1, max_retries=5, remaining_budget_s=600,
        rng=lambda _lo, _hi: -1.5,
    )
    assert d2 == ("s2_503", 18.5)
    assert s_agg.decide(
        err_503, mode="aggressive", dispatched_this_attempt=True, upstream_seen=False,
        client_emitted=False, attempt=2, max_retries=5, remaining_budget_s=600,
    ) is None

    # Hard gates: seen/emitted/non-retryable/budget
    for bad_exc in (
        RequestError(400, "bad"),
        RequestError(401, "unauth"),
        RequestError(403, "forbidden"),
        RequestError(429, "quota"),
        RequestError(504, "timeout"),
        UsageLimitExceeded("429"),
        SessionExpiredError("expired"),
        AuthError("auth"),
        asyncio.CancelledError(),
    ):
        assert SilentRetryState().decide(
            bad_exc, mode="aggressive", dispatched_this_attempt=True, upstream_seen=False,
            client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=600,
        ) is None
    assert SilentRetryState().decide(
        err_503, mode="aggressive", dispatched_this_attempt=True, upstream_seen=True,
        client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=600,
    ) is None
    assert SilentRetryState().decide(
        err_503, mode="aggressive", dispatched_this_attempt=True, upstream_seen=False,
        client_emitted=True, attempt=0, max_retries=5, remaining_budget_s=600,
    ) is None
    assert SilentRetryState().decide(
        err_503, mode="aggressive", dispatched_this_attempt=True, upstream_seen=False,
        client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=20.0,
        rng=lambda _lo, _hi: 0.0,
    ) is None


@pytest.mark.asyncio
async def test_handle_attempt_exception_silent_retry_and_post_sleep_gates(tmp_path: Path, monkeypatch):
    _db_path, bindings = _setup_prod_db(tmp_path)
    try:
        binding = bindings.acquire(2).__enter__()
        ctx = SessionContext(
            auth_file=str(tmp_path / "auth.json"),
            cookies={"SID": "x"},
            auth_user="0",
            cookie_id="cid-1",
            tier="Ultra",
        )
        route = Route(binding=binding, client=SimpleNamespace(), ctx=ctx)
        acc = AccountMeta(
            id="acc_one",
            name="a",
            email="a@example.invalid",
            created_at="2026-01-01T00:00:00+00:00",
            auth_user="0",
            tier="Ultra",
            enabled=True,
            cookie_id="cid-1",
        )
        fake_svc = SimpleNamespace(
            get_account=lambda aid: acc if aid == "acc_one" else None,
            is_cookie_generation_current=lambda aid, cid: aid == "acc_one" and cid == "cid-1",
        )
        monkeypatch.setattr(runtime_state, "account_service", fake_svc)
        monkeypatch.setattr(retry_executor, "record_call_history", lambda **_: None)
        monkeypatch.setattr(retry_executor, "record_request_rotator_event", lambda *_a, **_kw: None)

        set_member_prefs(
            bindings.db, 2, retry_mode="aggressive", inject_enabled=False,
            inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
        )
        slept: list[float] = []

        async def fake_sleep(d: float):
            slept.append(d)

        monkeypatch.setattr(asyncio, "sleep", fake_sleep)

        usage = Usage(bindings.db, binding.version)
        usage.start(MODEL, True, False)
        usage.round = 1
        usage.dispatch(est_input_tokens=12345)
        guard = RequestGuard(Limits(600, 240, 1500), stream=True, buffered=False)

        t_r = family_route.set(route)
        t_u = current_usage.set(usage)
        t_g = current_guard.set(guard)
        try:
            state = SilentRetryState()
            ok = await retry_executor.handle_attempt_exception(
                RequestError(503, "high demand"),
                attempt=0,
                model_path=MODEL,
                normalized_model=MODEL,
                request_ctx=ctx,
                has_yielded_data=False,
                endpoint="streamGenerateContent",
                stream=True,
                silent_retry_state=state,
                seq_before_attempt=0,
                client_emitted=False,
                switch_account=AsyncMock(return_value=False),
            )
            assert ok is True
            assert len(slept) == 1 and 8.0 <= slept[0] <= 12.0
            assert not usage.pending
            assert usage.outcome == "overloaded"

            # If admin turns off group retry switch during sleep, abort retry cleanly
            usage.dispatch(est_input_tokens=12345)
            async def flip_off_sleep(_d: float):
                set_group_prefs(bindings.db, retry_enabled=False, inject_enabled=True)

            monkeypatch.setattr(asyncio, "sleep", flip_off_sleep)
            with pytest.raises(HTTPException) as exc:
                await retry_executor.handle_attempt_exception(
                    RequestError(503, "high demand"),
                    attempt=1,
                    model_path=MODEL,
                    normalized_model=MODEL,
                    request_ctx=ctx,
                    has_yielded_data=False,
                    endpoint="streamGenerateContent",
                    stream=True,
                    silent_retry_state=state,
                    seq_before_attempt=1,
                    client_emitted=False,
                    switch_account=AsyncMock(return_value=False),
                )
            assert exc.value.status_code == 503
        finally:
            current_guard.reset(t_g)
            current_usage.reset(t_u)
            family_route.reset(t_r)
    finally:
        bindings.close()


@pytest.mark.asyncio
async def test_family_prefs_http_routes(tmp_path: Path, monkeypatch):
    _db_path, bindings = _setup_prod_db(tmp_path)
    ctrl_key = "c" * 40
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir()
    (cred_dir / "family-control").write_text(ctrl_key, encoding="utf-8")
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(cred_dir))
    monkeypatch.setattr("aistudio_api.config.settings.web_password", "test-pass")

    app = FastAPI()
    app.state.family = SimpleNamespace(bindings=bindings, key="chan-key", service=SimpleNamespace(
        list_accounts=list,
        get_account=lambda _: None,
        get_account_auth_path=lambda _: None,
    ))
    app.include_router(family_router)

    try:
        async with AsyncClient(transport=ASGITransport(app=app, client=("127.0.0.1", 1234)), base_url="http://127.0.0.1") as ac:
            mh = {"x-family-member": "2", "x-goog-api-key": "chan-key"}
            r = await ac.get("/api/family/me/prefs", headers=mh)
            assert r.status_code == 200
            assert r.json()["retry_mode"] == "off"

            r2 = await ac.post(
                "/api/family/me/prefs",
                headers=mh,
                json={
                    "retry_mode": "safe",
                    "inject_enabled": True,
                    "inject_position": "user_tail",
                    "inject_text": "SECRET_TEXT_123",
                    "inject_skip_non_stream": True,
                },
            )
            assert r2.status_code == 200
            assert r2.json()["retry_mode"] == "safe"
            assert r2.json()["inject_text"] == "SECRET_TEXT_123"

            # Admin toggle requires control key
            bad = await ac.post("/api/family/control/prefs", json={"retry_enabled": False, "inject_enabled": True})
            assert bad.status_code == 403

            ok_admin = await ac.post(
                "/api/family/control/prefs",
                headers={"x-family-control": ctrl_key},
                json={"retry_enabled": False, "inject_enabled": True},
            )
            assert ok_admin.status_code == 200
            assert ok_admin.json()["group_prefs"] == {
                "retry_enabled": False,
                "inject_enabled": True,
                "first_token_redraw_enabled": True,
                "auto_continue_enabled": True,
            }

            # Admin overview exposes privacy-safe summary only, never inject_text
            ov = await ac.get("/api/family/control", headers={"x-family-control": ctrl_key})
            assert ov.status_code == 200
            body_text = ov.text
            assert "SECRET_TEXT_123" not in body_text
            ov_json = ov.json()
            assert ov_json["group_prefs"] == {
                "retry_enabled": False,
                "inject_enabled": True,
                "first_token_redraw_enabled": True,
                "auto_continue_enabled": True,
            }
            assert ov_json["lines"][0]["prefs"]["inject_chars"] == len("SECRET_TEXT_123")
            assert "inject_text" not in ov_json["lines"][0]["prefs"]
            assert ov_json["lines"][0]["prefs"]["first_token_redraw_enabled"] is True
            assert ov_json["lines"][0]["prefs"]["auto_continue_enabled"] is False
    finally:
        bindings.close()


@pytest.mark.parametrize("pos", ["user_tail", "system_suffix", "system_prefix"])
def test_prompt_injection_tool_response_turn_behavior(pos: str, caplog):
    caplog.set_level("INFO", logger=w.__name__)
    marker = "PRIVATE_SYSTEM_PREF_TOKEN"
    prefs = EffectivePrefs(
        retry_mode="off",
        inject_enabled=True,
        inject_position=pos,
        inject_text=marker,
        inject_skip_non_stream=True,
        group_retry_enabled=True,
        group_inject_enabled=True,
    )
    tool_resp_req = _req(
        tools=[{"functionDeclarations": [{"name": "lookup"}]}],
        contents=[
            {"role": "model", "parts": [{"functionCall": {"name": "lookup", "id": "1"}}]},
            {
                "role": "tool",
                "parts": [
                    {"functionResponse": {"name": "lookup", "id": "1", "response": {"ok": True}}}
                ],
            },
        ],
    )
    out, mode = w.prepare(tool_resp_req, MODEL, stream=True, prefs=prefs)
    assert mode == "native"
    if pos == "user_tail":
        assert out.contents is tool_resp_req.contents
        assert out.systemInstruction is None
        assert out.generationConfig.thinkingConfig == {"mode": 1}
        assert "family_inject=skip_tool_response" in caplog.text
    else:
        assert out.systemInstruction is not None
        assert [p.text for p in out.systemInstruction.parts] == [marker]
        assert f"family_inject={pos} chars={len(marker)}" in caplog.text
    assert marker not in caplog.text


@pytest.mark.parametrize("is_html", [False, True])
@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("mode", ["off", "safe", "aggressive"])
@pytest.mark.parametrize("dispatched", [False, True])
@pytest.mark.asyncio
async def test_html_and_plain_http_503_504_classification_and_retry(
    tmp_path: Path, monkeypatch, is_html: bool, stream: bool, mode: str, dispatched: bool
):
    _db_path, bindings = _setup_prod_db(tmp_path)
    try:
        binding = bindings.acquire(2).__enter__()
        ctx = SessionContext(
            auth_file=str(tmp_path / "auth.json"),
            cookies={"SID": "x"},
            auth_user="0",
            cookie_id="cid-1",
            tier="Ultra",
        )
        route = Route(binding=binding, client=SimpleNamespace(), ctx=ctx)
        acc = AccountMeta(
            id="acc_one", name="a", email="a@example.invalid",
            created_at="2026-01-01T00:00:00+00:00", auth_user="0",
            tier="Ultra", enabled=True, cookie_id="cid-1",
        )
        fake_svc = SimpleNamespace(
            get_account=lambda aid: acc if aid == "acc_one" else None,
            is_cookie_generation_current=lambda aid, cid: aid == "acc_one" and cid == "cid-1",
        )
        monkeypatch.setattr(runtime_state, "account_service", fake_svc)
        monkeypatch.setattr(retry_executor, "record_call_history", lambda **_: None)
        monkeypatch.setattr(retry_executor, "record_request_rotator_event", lambda *_a, **_kw: None)
        monkeypatch.setattr(asyncio, "sleep", AsyncMock())
        set_member_prefs(
            bindings.db, 2, retry_mode=mode, inject_enabled=False,
            inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
        )

        for status, expected_outcome in ((503, "overloaded"), (504, "timeout")):
            body = (
                f"<!DOCTYPE html><html><title>{status}</title><body>err</body></html>"
                if is_html
                else f"upstream error {status}"
            )
            if stream:
                class FakeStreamSession:
                    def __init__(self, status_code: int, payload: bytes):
                        self._status_code = status_code
                        self._payload = payload

                    async def send_streaming_request(self, **_kw):
                        yield "status", self._status_code
                        yield "chunk", self._payload

                gw = StreamingGateway(session=FakeStreamSession(status, body.encode()))
                with pytest.raises((RequestError, TransportError)) as raised:
                    async for _ in gw.stream_chat(
                        request=PreparedRequest(url="u", headers={}, body="[]"), model=MODEL
                    ):
                        pass
                err = raised.value
            else:
                class FakeSyncSession:
                    def __init__(self, status_code: int, payload: bytes):
                        self._status_code = status_code
                        self._payload = payload

                    async def send_request(self, **_kw):
                        return self._status_code, self._payload

                cli = AIStudioClient()
                cli._session = FakeSyncSession(status, body.encode())
                with pytest.raises((RequestError, TransportError)) as raised:
                    await cli.generate_content(
                        model=MODEL,
                        prepared=PreparedRequest(url="u", headers={}, body="[]"),
                    )
                err = raised.value

            assert http_status_of(err) == status
            assert classify_gemini_error_payload(err)[0] == status
            assert not is_pre_dispatch_or_connect_error(err, dispatched_this_attempt=dispatched)

            usage = Usage(bindings.db, binding.version)
            usage.start(MODEL, stream, False)
            usage.round = 1
            seq_before = usage.seq
            if dispatched:
                usage.dispatch(est_input_tokens=100)
            guard = RequestGuard(Limits(60, 30, 1500), stream=stream, buffered=False)
            switch_mock = AsyncMock(return_value=False)

            t_r = family_route.set(route)
            t_u = current_usage.set(usage)
            t_g = current_guard.set(guard)
            try:
                state = SilentRetryState()
                should_retry = status == 503 and mode == "aggressive"
                if should_retry:
                    res = await retry_executor.handle_attempt_exception(
                        err,
                        attempt=0,
                        model_path=MODEL,
                        normalized_model=MODEL,
                        request_ctx=ctx,
                        has_yielded_data=False,
                        stream=stream,
                        silent_retry_state=state,
                        seq_before_attempt=seq_before,
                        client_emitted=False,
                        switch_account=switch_mock,
                    )
                    assert res is True
                    assert state.total_used == 1
                    assert state.s2_used == 1
                else:
                    with pytest.raises(HTTPException) as http_exc:
                        await retry_executor.handle_attempt_exception(
                            err,
                            attempt=0,
                            model_path=MODEL,
                            normalized_model=MODEL,
                            request_ctx=ctx,
                            has_yielded_data=False,
                            stream=stream,
                            silent_retry_state=state,
                            seq_before_attempt=seq_before,
                            client_emitted=False,
                            switch_account=switch_mock,
                        )
                    assert http_exc.value.status_code == status
                    assert state.total_used == 0
                if dispatched:
                    assert usage.outcome == expected_outcome
                switch_mock.assert_not_awaited()
            finally:
                current_guard.reset(t_g)
                current_usage.reset(t_u)
                family_route.reset(t_r)
                usage.close()
    finally:
        bindings.close()


def test_silent_retry_plan_status_precedence_and_unknown_errors():
    assert stage_allowed("aggressive", "s2_503") is True
    assert stage_allowed("safe", "s2_503") is False
    assert stage_allowed("safe", "s1_blip") is True
    assert stage_allowed("off", "s0_connect") is False

    html_502 = classify_error(502, "<!doctype html><html>502</html>", "text/html")
    html_500 = classify_error(500, "<html>500</html>", "text/html")
    html_403 = classify_error(403, "<html>forbidden</html>", "text/html")
    html_404 = classify_error(404, "<html>not found</html>", "text/html")
    html_413 = classify_error(413, "<html>too large</html>", "text/html")
    html_503 = classify_error(503, "<html>503</html>", "text/html")
    html_504 = classify_error(504, "<html>504</html>", "text/html")
    html_200 = TransportError("upstream returned HTML error page on HTTP 200")
    ambiguous_404 = RequestError(404, "Ambiguous request for service '' generateContent")
    unrecognized = RuntimeError("mystery failure")

    s = SilentRetryState()
    assert s.plan(html_502, mode="safe", dispatched_this_attempt=False, upstream_seen=False, client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=600) == ("s1_blip", 2.0)
    assert s.plan(html_500, mode="safe", dispatched_this_attempt=True, upstream_seen=False, client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=600) == ("s1_blip", 2.0)
    assert s.plan(ambiguous_404, mode="safe", dispatched_this_attempt=True, upstream_seen=False, client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=600) == ("s1_blip", 2.0)
    for blocked in (html_403, html_404, html_413, html_503, html_504, unrecognized):
        assert s.plan(blocked, mode="safe", dispatched_this_attempt=False, upstream_seen=False, client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=600) is None
    assert s.plan(html_200, mode="safe", dispatched_this_attempt=True, upstream_seen=False, client_emitted=False, attempt=0, max_retries=5, remaining_budget_s=600) == ("s1_blip", 2.0)
    assert s.total_used == 0


@pytest.mark.parametrize(
    "scenario",
    [
        "downgrade_503",
        "group_off_404",
        "pause_slot",
        "cookie_replaced",
        "check_error",
        "low_budget",
    ],
)
@pytest.mark.asyncio
async def test_post_sleep_veto_blocks_retry_and_legacy_fallbacks(
    tmp_path: Path, monkeypatch, caplog, scenario: str
):
    caplog.set_level("INFO")
    _db_path, bindings = _setup_prod_db(tmp_path)
    try:
        binding = bindings.acquire(2).__enter__()
        ctx = SessionContext(
            auth_file=str(tmp_path / "auth.json"),
            cookies={"SID": "x"},
            auth_user="0",
            cookie_id="cid-1",
            tier="Ultra",
        )
        route = Route(binding=binding, client=SimpleNamespace(), ctx=ctx)
        acc = AccountMeta(
            id="acc_one", name="a", email="a@example.invalid",
            created_at="2026-01-01T00:00:00+00:00", auth_user="0",
            tier="Ultra", enabled=True, cookie_id="cid-1",
        )
        cookie_current = {"ok": True}
        fake_svc = SimpleNamespace(
            get_account=lambda aid: acc if aid == "acc_one" else None,
            is_cookie_generation_current=lambda aid, cid: cookie_current["ok"] and aid == "acc_one" and cid == "cid-1",
        )
        monkeypatch.setattr(runtime_state, "account_service", fake_svc)
        monkeypatch.setattr(retry_executor, "record_call_history", lambda **_: None)
        monkeypatch.setattr(retry_executor, "record_request_rotator_event", lambda *_a, **_kw: None)
        set_member_prefs(
            bindings.db, 2, retry_mode="aggressive", inject_enabled=False,
            inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
        )

        usage = Usage(bindings.db, binding.version)
        usage.start(MODEL, True, False)
        usage.round = 1
        usage.dispatch(est_input_tokens=1234)
        guard = RequestGuard(Limits(60, 30, 1500), stream=True, buffered=False)
        if scenario == "low_budget":
            guard.end = guard.clock() + 30.0

        exc_in = (
            RequestError(404, "Ambiguous request for service '' generateContent")
            if scenario == "group_off_404"
            else RequestError(503, "high demand")
        )
        orig_get_eff = retry_executor.get_effective_prefs
        calls = {"n": 0}

        def maybe_fail_prefs(db, member):
            calls["n"] += 1
            if scenario == "check_error" and calls["n"] >= 2:
                raise RuntimeError("db read boom")
            return orig_get_eff(db, member)

        if scenario == "check_error":
            monkeypatch.setattr(retry_executor, "get_effective_prefs", maybe_fail_prefs)

        async def mutate_during_sleep(_d: float):
            if scenario == "downgrade_503":
                set_member_prefs(
                    bindings.db, 2, retry_mode="safe", inject_enabled=False,
                    inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
                )
            elif scenario == "group_off_404":
                set_group_prefs(bindings.db, retry_enabled=False, inject_enabled=True)
            elif scenario == "pause_slot":
                bindings.db.execute("UPDATE slots SET paused=1 WHERE id=1")
                bindings.db.commit()
            elif scenario == "cookie_replaced":
                cookie_current["ok"] = False
            elif scenario == "low_budget":
                guard.end = guard.clock() + 5.0

        monkeypatch.setattr(asyncio, "sleep", mutate_during_sleep)
        switch_mock = AsyncMock(return_value=False)
        state = SilentRetryState()

        t_r = family_route.set(route)
        t_u = current_usage.set(usage)
        t_g = current_guard.set(guard)
        try:
            with pytest.raises(HTTPException) as exc_out:
                await retry_executor.handle_attempt_exception(
                    exc_in,
                    attempt=0,
                    model_path=MODEL,
                    normalized_model=MODEL,
                    request_ctx=ctx,
                    has_yielded_data=False,
                    stream=True,
                    silent_retry_state=state,
                    seq_before_attempt=0,
                    client_emitted=False,
                    switch_account=switch_mock,
                )
            expected_status = 404 if scenario == "group_off_404" else 503
            assert exc_out.value.status_code == expected_status
            assert state.total_used == 0
            assert "family_silent_retry_planned" in caplog.text
            assert "family_silent_retry_cancelled" in caplog.text
            assert "family_silent_retry_execute" not in caplog.text
            assert "切换账号重试" not in caplog.text
            switch_mock.assert_not_awaited()
            assert bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 1
        finally:
            current_guard.reset(t_g)
            current_usage.reset(t_u)
            family_route.reset(t_r)
            usage.close()
    finally:
        bindings.close()


@pytest.mark.parametrize("legacy_exc,expected_status,expected_msg", [
    (RequestError(204, "No content"), 502, "上游未返回有效内容"),
    (RequestError(404, "Ambiguous request for service '' generateContent"), 404, None),
])
@pytest.mark.asyncio
async def test_family_group_blocks_legacy_204_and_404_when_retry_off(
    tmp_path: Path, monkeypatch, legacy_exc: Exception, expected_status: int, expected_msg: str | None
):
    _db_path, bindings = _setup_prod_db(tmp_path)
    try:
        binding = bindings.acquire(2).__enter__()
        ctx = SessionContext(
            auth_file=str(tmp_path / "auth.json"),
            cookies={"SID": "x"},
            auth_user="0",
            cookie_id="cid-1",
            tier="Ultra",
        )
        route = Route(binding=binding, client=SimpleNamespace(), ctx=ctx)
        acc = AccountMeta(
            id="acc_one", name="a", email="a@example.invalid",
            created_at="2026-01-01T00:00:00+00:00", auth_user="0",
            tier="Ultra", enabled=True, cookie_id="cid-1",
        )
        monkeypatch.setattr(runtime_state, "account_service", SimpleNamespace(
            get_account=lambda aid: acc,
            is_cookie_generation_current=lambda aid, cid: True,
        ))
        monkeypatch.setattr(retry_executor, "record_call_history", lambda **_: None)
        monkeypatch.setattr(retry_executor, "record_request_rotator_event", lambda *_a, **_kw: None)
        set_group_prefs(bindings.db, retry_enabled=False, inject_enabled=True)
        set_member_prefs(
            bindings.db, 2, retry_mode="aggressive", inject_enabled=False,
            inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
        )
        usage = Usage(bindings.db, binding.version)
        usage.start(MODEL, True, False)
        t_r = family_route.set(route)
        t_u = current_usage.set(usage)
        try:
            with pytest.raises(HTTPException) as exc_out:
                await retry_executor.handle_attempt_exception(
                    legacy_exc,
                    attempt=0,
                    model_path=MODEL,
                    normalized_model=MODEL,
                    request_ctx=ctx,
                    has_yielded_data=False,
                    stream=True,
                    silent_retry_state=SilentRetryState(),
                    seq_before_attempt=0,
                    client_emitted=False,
                    switch_account=AsyncMock(return_value=False),
                )
            assert exc_out.value.status_code == expected_status
            if expected_msg:
                assert expected_msg in str(exc_out.value.detail)
        finally:
            current_usage.reset(t_u)
            family_route.reset(t_r)
            usage.close()
    finally:
        bindings.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status_code", "partial", "expected_cls", "expected_status"),
    [
        (429, b"", UsageLimitExceeded, None),
        (429, b"<!DOCTYPE html><html>429", UsageLimitExceeded, None),
        (503, b"", RequestError, 503),
        (503, b"<!DOCTYPE html><html>503", TransportError, 503),
        (504, b"", RequestError, 504),
        (504, b"<!DOCTYPE html><html>504", TransportError, 504),
        (0, b"", TransportError, None),
        (200, b"", TransportError, None),
    ],
)
async def test_streaming_gateway_status_then_error_preserves_http_status(
    status_code: int, partial: bytes, expected_cls: type[Exception], expected_status: int | None
):
    class EventSession:
        def __init__(self, code: int, chunk: bytes):
            self._code = code
            self._chunk = chunk

        async def send_streaming_request(self, **_kw):
            if self._code:
                yield "status", self._code
            if self._chunk:
                yield "chunk", self._chunk
            yield "error", "ReadError: synthetic disconnect"

    gw = StreamingGateway(session=EventSession(status_code, partial))
    with pytest.raises(expected_cls) as exc:
        async for _ in gw.stream_chat(
            request=PreparedRequest(url="u", headers={}, body="[]"), model=MODEL
        ):
            pass
    assert http_status_of(exc.value) == expected_status


def _make_family_transport_env(tmp_path: Path, monkeypatch):
    from aistudio_api.application import api_service_gemini as api_gem
    from aistudio_api.application.account_rotator import AccountRotator
    from aistudio_api.infrastructure.gateway.client import PreparedRequest
    from aistudio_api.infrastructure.gateway.transport import HTTPStreamTransport

    _db_path, bindings = _setup_prod_db(tmp_path)
    binding = bindings.acquire(2).__enter__()
    auth_dir = tmp_path / "acc_one"
    auth_dir.mkdir(exist_ok=True)
    auth_file = auth_dir / "auth.json"
    auth_file.write_text('{"cookies": []}', encoding="utf-8")
    ctx = SessionContext(
        auth_file=str(auth_file),
        cookies={"SID": "synth"},
        auth_user="0",
        cookie_id="cid-1",
        tier="Ultra",
    )
    acc = AccountMeta(
        id="acc_one", name="a", email="a@example.invalid",
        created_at="2026-01-01T00:00:00+00:00", auth_user="0",
        tier="Ultra", enabled=True, cookie_id="cid-1",
    )
    fake_store = SimpleNamespace(
        list_accounts=lambda: [acc],
        get_account=lambda aid: acc if aid == "acc_one" else None,
        get_active_account=lambda: acc,
    )
    monkeypatch.setattr(
        "aistudio_api.application.account_rotator.resolve_rotator_state_file",
        lambda: tmp_path / "rotator.json",
    )
    rotator = AccountRotator(fake_store)
    fake_svc = SimpleNamespace(
        get_account=lambda aid: acc if aid == "acc_one" else None,
        is_cookie_generation_current=lambda aid, cid: aid == "acc_one" and cid == "cid-1",
        get_account_auth_path=lambda aid: auth_file if aid == "acc_one" else None,
        toggle_account_enabled=lambda *_a, **_kw: None,
    )
    monkeypatch.setattr(runtime_state, "account_service", fake_svc)
    monkeypatch.setattr(runtime_state, "rotator", rotator)
    monkeypatch.setattr(retry_executor, "record_call_history", lambda **_: None)
    monkeypatch.setattr(asyncio, "sleep", AsyncMock())
    monkeypatch.setattr(
        api_gem,
        "prepare_content_request",
        AsyncMock(
            return_value=PreparedRequest(
                url="https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GenerateContent",
                headers={},
                body='["models/gemini-4-carbon",[[[[[null,"hi"]],"user"]]]]',
                ctx=ctx,
            )
        ),
    )

    transport = HTTPStreamTransport(use_ipc=False)
    client = AIStudioClient()
    client._session._transport = transport
    client._session.build_request_headers = lambda headers, auth_user="0": dict(headers)
    route = Route(binding=binding, client=client, ctx=ctx)
    return bindings, binding, route, rotator, transport, client


async def _consume_asgi(response) -> tuple[int, list[tuple[bytes, bytes]], bytes]:
    import h11

    sent: list[dict] = []

    async def send(msg):
        sent.append(msg)

    await response.stream_response(send)
    start = next(m for m in sent if m["type"] == "http.response.start")
    status = start["status"]
    headers = start.get("headers", [])
    body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    # Verify wire legality with real h11 server serializer
    conn = h11.Connection(h11.SERVER)
    conn.receive_data(b"POST /v1beta/models/gemini-4-carbon:generateContent HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n")
    conn.next_event()
    conn.next_event()
    conn.send(h11.Response(status_code=status, headers=headers))
    if body:
        conn.send(h11.Data(data=body))
    conn.send(h11.EndOfMessage())
    return status, headers, body


@pytest.mark.parametrize("complete", [False, True])
@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("mode", ["off", "safe", "aggressive"])
@pytest.mark.parametrize("status_code", [429, 503, 504])
@pytest.mark.asyncio
async def test_http_truncated_error_body_preserves_status_ledger_and_cooldown(
    tmp_path: Path, monkeypatch, complete: bool, stream: bool, mode: str, status_code: int
):
    import json

    import httpx

    from aistudio_api.application import api_service_gemini as api_gem

    bindings, binding, route, rotator, transport, client = _make_family_transport_env(tmp_path, monkeypatch)
    dispatches: list[int] = []

    class TruncatedErrorStream(httpx.AsyncByteStream):
        def __init__(self, first: bytes):
            self._first = first

        async def __aiter__(self):
            yield self._first
            raise httpx.ReadError("synthetic read drop after headers")

    def handler(request: httpx.Request) -> httpx.Response:
        dispatches.append(1)
        return httpx.Response(
            status_code,
            headers={"content-type": "text/html"},
            stream=TruncatedErrorStream(b"<!DOCTYPE html><html>err"),
        )

    transport._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    set_member_prefs(
        bindings.db, 2, retry_mode=mode, inject_enabled=False,
        inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
    )
    usage = Usage(bindings.db, binding.version)
    t_r = family_route.set(route)
    t_u = current_usage.set(usage)
    try:
        req = _req(familyComplete=complete)
        if stream:
            resp = await api_gem.handle_gemini_generate_content(MODEL, req, client, stream=True)
            out_status, _, raw_body = await _consume_asgi(resp)
            err_code = json.loads(raw_body)["error"]["code"]
        else:
            with pytest.raises(HTTPException) as exc_out:
                await api_gem.handle_gemini_generate_content(MODEL, req, client, stream=False)
            out_status = exc_out.value.status_code
            err_code = out_status

        assert out_status == status_code
        assert err_code == status_code
        usage.close()
        expected_dispatches = 3 if (status_code == 503 and mode == "aggressive") else 1
        assert len(dispatches) == expected_dispatches
        assert bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == expected_dispatches
        outcomes = [r[0] for r in bindings.db.execute("SELECT outcome FROM attempt_events ORDER BY seq").fetchall()]
        expected_outcome = {429: "rate_limited", 503: "overloaded", 504: "timeout"}[status_code]
        assert outcomes == [expected_outcome] * expected_dispatches
        cd = rotator.get_account_stats("acc_one").get_cooldown_remaining(MODEL)
        if status_code == 429:
            assert cd > 0
        else:
            assert cd == 0
    finally:
        await transport._client.aclose()
        current_usage.reset(t_u)
        family_route.reset(t_r)
        usage.close()
        bindings.close()


@pytest.mark.parametrize("mode", ["off", "safe", "aggressive"])
@pytest.mark.asyncio
async def test_http_connect_error_and_midstream_200_read_error_controls(
    tmp_path: Path, monkeypatch, mode: str
):
    import httpx

    from aistudio_api.application import api_service_gemini as api_gem

    # 1. Pre-header connect error: retried in safe/aggressive, not in off
    bindings, binding, route, _rot, transport, client = _make_family_transport_env(tmp_path, monkeypatch)
    dispatches: list[int] = []

    def connect_fail(request: httpx.Request) -> httpx.Response:
        dispatches.append(1)
        raise httpx.ConnectError("Connection refused")

    transport._client = httpx.AsyncClient(transport=httpx.MockTransport(connect_fail))
    set_member_prefs(
        bindings.db, 2, retry_mode=mode, inject_enabled=False,
        inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
    )
    usage = Usage(bindings.db, binding.version)
    t_r = family_route.set(route)
    t_u = current_usage.set(usage)
    try:
        resp = await api_gem.handle_gemini_generate_content(MODEL, _req(), client, stream=True)
        out_status, _, _ = await _consume_asgi(resp)
        assert out_status == 502
        expected = 1 if mode == "off" else 3
        assert len(dispatches) == expected
    finally:
        await transport._client.aclose()
        current_usage.reset(t_u)
        family_route.reset(t_r)
        usage.close()
        bindings.close()

    # 2. HTTP 200 mid-stream error after visible chunk: never replayed in any mode
    d2 = tmp_path / "case2"
    d2.mkdir()
    bindings2, binding2, route2, _rot2, transport2, client2 = _make_family_transport_env(d2, monkeypatch)
    dispatches2: list[int] = []

    class MidStreamDrop(httpx.AsyncByteStream):
        async def __aiter__(self):
            import json

            candidate = [[[[None, "partial"]], "model"], None]
            yield json.dumps([[[[candidate], None, [100, 5, 105]]]]).encode()
            raise httpx.ReadError("mid-stream disconnect")

    def ok_then_drop(request: httpx.Request) -> httpx.Response:
        dispatches2.append(1)
        return httpx.Response(200, stream=MidStreamDrop())

    transport2._client = httpx.AsyncClient(transport=httpx.MockTransport(ok_then_drop))
    set_member_prefs(
        bindings2.db, 2, retry_mode=mode, inject_enabled=False,
        inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
    )
    usage2 = Usage(bindings2.db, binding2.version)
    t_r2 = family_route.set(route2)
    t_u2 = current_usage.set(usage2)
    try:
        resp = await api_gem.handle_gemini_generate_content(MODEL, _req(), client2, stream=True)
        await _consume_asgi(resp)
        assert len(dispatches2) == 1
    finally:
        await transport2._client.aclose()
        current_usage.reset(t_u2)
        family_route.reset(t_r2)
        usage2.close()
        bindings2.close()


@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("status_code", [429, 503, 504])
@pytest.mark.asyncio
async def test_ipc_error_preserves_http_status_and_cooldown(
    tmp_path: Path, monkeypatch, stream: bool, status_code: int
):
    from aistudio_api.application import api_service_gemini as api_gem

    bindings, binding, route, rotator, transport, client = _make_family_transport_env(tmp_path, monkeypatch)
    dispatches: list[int] = []

    class FakeIPC:
        def __init__(self, code: int):
            self._code = code

        async def request(self, _method, _params, timeout=None):
            dispatches.append(1)
            return {"ok": False, "status": self._code, "error": "ipc truncated"}

        async def stream_request(self, _method, _params, timeout=None):
            dispatches.append(1)
            yield {"event": "response", "status": self._code, "ok": True}
            yield {"event": "error", "ok": False, "status": self._code, "error": "ipc stream drop"}

    transport._use_ipc = True
    transport._ipc_process = FakeIPC(status_code)
    monkeypatch.setattr(transport, "_resolve_ipc_process", lambda *_a, **_kw: transport._ipc_process)
    set_member_prefs(
        bindings.db, 2, retry_mode="safe", inject_enabled=False,
        inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
    )
    usage = Usage(bindings.db, binding.version)
    t_r = family_route.set(route)
    t_u = current_usage.set(usage)
    try:
        if stream:
            resp = await api_gem.handle_gemini_generate_content(MODEL, _req(), client, stream=True)
            out_status, _, _ = await _consume_asgi(resp)
        else:
            with pytest.raises(HTTPException) as exc_out:
                await api_gem.handle_gemini_generate_content(MODEL, _req(), client, stream=False)
            out_status = exc_out.value.status_code
        assert out_status == status_code
        assert len(dispatches) == 1
        usage.close()
        outcome = bindings.db.execute("SELECT outcome FROM attempt_events").fetchone()[0]
        assert outcome == {429: "rate_limited", 503: "overloaded", 504: "timeout"}[status_code]
        assert (rotator.get_account_stats("acc_one").get_cooldown_remaining(MODEL) > 0) is (status_code == 429)
    finally:
        current_usage.reset(t_u)
        family_route.reset(t_r)
        usage.close()
        bindings.close()


@pytest.mark.parametrize("complete", [False, True])
@pytest.mark.parametrize("stream", [True, False])
@pytest.mark.parametrize("mode", ["off", "safe", "aggressive"])
@pytest.mark.asyncio
async def test_family_http_204_maps_to_502_no_retry_and_h11_valid(
    tmp_path: Path, monkeypatch, complete: bool, stream: bool, mode: str
):
    import json

    import httpx

    from aistudio_api.api.app import http_exception_handler
    from aistudio_api.application import api_service_gemini as api_gem

    bindings, binding, route, _rotator, transport, client = _make_family_transport_env(tmp_path, monkeypatch)
    dispatches: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        dispatches.append(1)
        return httpx.Response(204)

    transport._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    set_member_prefs(
        bindings.db, 2, retry_mode=mode, inject_enabled=False,
        inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
    )
    usage = Usage(bindings.db, binding.version)
    t_r = family_route.set(route)
    t_u = current_usage.set(usage)
    try:
        req = _req(familyComplete=complete)
        if stream:
            resp = await api_gem.handle_gemini_generate_content(MODEL, req, client, stream=True)
            out_status, _, raw_body = await _consume_asgi(resp)
            payload = json.loads(raw_body)
        else:
            with pytest.raises(HTTPException) as exc_out:
                await api_gem.handle_gemini_generate_content(MODEL, req, client, stream=False)
            fake_req = SimpleNamespace(url=SimpleNamespace(path="/v1beta/models/gemini-4-carbon:generateContent"))
            json_resp = await http_exception_handler(fake_req, exc_out.value)
            out_status = json_resp.status_code
            payload = json.loads(json_resp.body)
            # Validate via real h11 server serializer (204 with body would raise LocalProtocolError)
            import h11
            conn = h11.Connection(h11.SERVER)
            conn.receive_data(b"POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n")
            conn.next_event()
            conn.next_event()
            conn.send(h11.Response(status_code=out_status, headers=json_resp.raw_headers))
            conn.send(h11.Data(data=json_resp.body))
            conn.send(h11.EndOfMessage())

        assert out_status == 502
        assert payload["error"]["code"] == 502
        assert "上游未返回有效内容" in payload["error"]["message"]
        assert len(dispatches) == 1
        usage.close()
        assert bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 1
        assert bindings.db.execute("SELECT outcome FROM attempt_events").fetchone()[0] == "empty_204"
    finally:
        await transport._client.aclose()
        current_usage.reset(t_u)
        family_route.reset(t_r)
        usage.close()
        bindings.close()


@pytest.mark.asyncio
async def test_http_204_late_keepalive_and_error_classifier_mapping():
    import json

    from aistudio_api.application import api_service_gemini as api_gem

    # Direct error_classifier mapping for RequestError(204)
    code, msg, status_str = classify_gemini_error_payload(RequestError(204, "No content"))
    assert code == 502
    assert "上游未返回有效内容" in msg
    assert status_str == "UNAVAILABLE"

    # Non-streaming keepalive_stream late error frame emits JSON code=502
    orig_wait_for = asyncio.wait_for
    calls = {"n": 0}

    async def fast_timeout(aw, timeout=None):
        calls["n"] += 1
        if calls["n"] == 1:
            raise TimeoutError
        return await orig_wait_for(aw, timeout=timeout)

    async def raise_204(*_a, **_kw):
        await asyncio.sleep(0.01)
        raise RequestError(204, "No content")

    old_do = api_gem._do_generate_content
    old_wf = asyncio.wait_for
    api_gem._do_generate_content = raise_204
    asyncio.wait_for = fast_timeout
    try:
        resp = await api_gem.handle_gemini_generate_content(MODEL, _req(), object(), stream=False)
        chunks = [c async for c in resp.body_iterator]
    finally:
        api_gem._do_generate_content = old_do
        asyncio.wait_for = old_wf
    payload = json.loads(b"".join(chunks).decode("utf-8").strip())
    assert payload["error"]["code"] == 502
    assert "上游未返回有效内容" in payload["error"]["message"]


@pytest.mark.parametrize("mode", ["off", "safe", "aggressive"])
@pytest.mark.parametrize(
    ("case", "expected_http", "expected_outcome", "expect_cooldown"),
    [
        ("pre_header", 502, "unknown", False),
        ("unary_200_eof", 502, "unknown", False),
        ("unary_429_eof", 429, "rate_limited", True),
        ("unary_503_eof", 503, "overloaded", False),
        ("unary_503_oversized", 503, "overloaded", False),
        ("unary_504_eof", 504, "timeout", False),
    ],
)
@pytest.mark.asyncio
async def test_ipc_go_wire_protocol_unary_errors(
    tmp_path: Path,
    monkeypatch,
    mode: str,
    case: str,
    expected_http: int,
    expected_outcome: str,
    expect_cooldown: bool,
):
    """Cross-process contract: exact Go ipcResponse JSON shapes fed through HTTPStreamTransport."""
    import base64
    import json

    from aistudio_api.application import api_service_gemini as api_gem

    bindings, binding, route, rotator, transport, client = _make_family_transport_env(tmp_path, monkeypatch)
    dispatches: list[int] = []
    partial_b64 = base64.b64encode(b"<!DOCTYPE html><html>err").decode("ascii")

    def build_go_wire_line(kind: str) -> str:
        if kind == "pre_header":
            return json.dumps({"id": 1, "ok": False, "error": "dial tcp timeout"})
        if kind == "unary_200_eof":
            return json.dumps({"id": 1, "ok": False, "status": 200, "error": "unexpected EOF"})
        if kind == "unary_429_eof":
            return json.dumps({
                "id": 1, "ok": False, "status": 429,
                "setCookie": ["SIDCC=rot-429; Path=/; Domain=.google.com"],
                "body": partial_b64, "error": "unexpected EOF",
            })
        if kind == "unary_503_eof":
            return json.dumps({
                "id": 1, "ok": False, "status": 503,
                "setCookie": ["SIDCC=rot-503; Path=/; Domain=.google.com"],
                "body": partial_b64, "error": "unexpected EOF",
            })
        if kind == "unary_503_oversized":
            return json.dumps({
                "id": 1, "ok": False, "status": 503,
                "body": partial_b64, "error": "unary response exceeded maxUnaryBodyBytes",
            })
        return json.dumps({
            "id": 1, "ok": False, "status": 504,
            "body": partial_b64, "error": "unexpected EOF",
        })

    class WireIPC:
        def __init__(self, wire_case: str):
            self._wire_case = wire_case

        async def request(self, _method, _params, timeout=None):
            dispatches.append(1)
            # Round-trip through JSON to match daemon.py decoding real Go stdout lines
            return json.loads(build_go_wire_line(self._wire_case))

    transport._use_ipc = True
    transport._ipc_process = WireIPC(case)
    monkeypatch.setattr(transport, "_resolve_ipc_process", lambda *_a, **_kw: transport._ipc_process)
    set_member_prefs(
        bindings.db, 2, retry_mode=mode, inject_enabled=False,
        inject_position="user_tail", inject_text="", inject_skip_non_stream=True,
    )
    usage = Usage(bindings.db, binding.version)
    t_r = family_route.set(route)
    t_u = current_usage.set(usage)
    try:
        with pytest.raises(HTTPException) as exc_out:
            await api_gem.handle_gemini_generate_content(MODEL, _req(), client, stream=False)
        assert exc_out.value.status_code == expected_http
        usage.close()
        if case == "pre_header":
            expected_dispatches = 1 if mode == "off" else 3
        elif case == "unary_200_eof":
            expected_dispatches = 1 if mode == "off" else 2
        elif case in ("unary_503_eof", "unary_503_oversized"):
            expected_dispatches = 3 if mode == "aggressive" else 1
        else:
            expected_dispatches = 1
        assert len(dispatches) == expected_dispatches
        assert bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == expected_dispatches
        outcomes = [r[0] for r in bindings.db.execute("SELECT outcome FROM attempt_events ORDER BY seq").fetchall()]
        assert outcomes == [expected_outcome] * expected_dispatches
        cd = rotator.get_account_stats("acc_one").get_cooldown_remaining(MODEL)
        assert (cd > 0) is expect_cooldown
    finally:
        current_usage.reset(t_u)
        family_route.reset(t_r)
        usage.close()
        bindings.close()


@pytest.mark.parametrize("path_kind", ["http_unary", "http_stream", "ipc_unary", "ipc_stream"])
@pytest.mark.parametrize(
    ("header_val", "body_bytes", "min_cd", "max_cd"),
    [
        ("1234", b"rate limited", 1200.0, 1240.0),
        ("http_date_1234", b"rate limited", 1190.0, 1240.0),
        ("not-a-date", b"rate limited", 1.0, 65.0),
        ("-5", b"rate limited", 1.0, 65.0),
        ("1234", b'{"error":{"code":429,"message":"Please retry in 15s"}}', 10.0, 20.0),
    ],
)
@pytest.mark.asyncio
async def test_retry_after_header_sets_real_cooldown_all_paths(
    tmp_path: Path,
    monkeypatch,
    path_kind: str,
    header_val: str,
    body_bytes: bytes,
    min_cd: float,
    max_cd: float,
):
    import base64
    import time as _time
    from email.utils import formatdate

    import httpx

    from aistudio_api.application import api_service_gemini as api_gem

    bindings, binding, route, rotator, transport, client = _make_family_transport_env(tmp_path, monkeypatch)
    effective_hdr = (
        formatdate(_time.time() + 1234, usegmt=True)
        if header_val == "http_date_1234"
        else header_val
    )
    resp_headers = {"retry-after": effective_hdr, "content-type": "application/json"}
    is_stream = path_kind.endswith("_stream")

    if path_kind.startswith("http_"):
        class FakeHTTPClient:
            def build_request(self, method, url, headers=None, content=None):
                return httpx.Request(method, url, headers=headers, content=content)

            async def send(self, _req, stream=False):
                return httpx.Response(429, headers=resp_headers, content=body_bytes)

            async def post(self, _url, headers=None, content=None):
                return httpx.Response(429, headers=resp_headers, content=body_bytes)

        async def _fake_get_client():
            return FakeHTTPClient()

        monkeypatch.setattr(transport, "_get_client", _fake_get_client)
        monkeypatch.setattr(transport, "_resolve_ipc_process", lambda *_a, **_kw: None)
    else:
        b64 = base64.b64encode(body_bytes).decode("ascii")

        class FakeIPC:
            async def request(self, _method, _params, timeout=None):
                return {
                    "id": 1, "ok": False, "status": 429,
                    "headers": resp_headers, "body": b64,
                    "error": "unexpected EOF",
                }

            async def stream_request(self, _method, _params, timeout=None):
                yield {"id": 1, "event": "response", "ok": True, "status": 429, "headers": resp_headers}
                yield {"id": 1, "event": "chunk", "ok": True, "data": b64}
                yield {"id": 1, "event": "done", "ok": True}

        transport._use_ipc = True
        transport._ipc_process = FakeIPC()
        monkeypatch.setattr(transport, "_resolve_ipc_process", lambda *_a, **_kw: transport._ipc_process)

    usage = Usage(bindings.db, binding.version)
    t_r = family_route.set(route)
    t_u = current_usage.set(usage)
    try:
        if is_stream:
            resp = await api_gem.handle_gemini_generate_content(MODEL, _req(), client, stream=True)
            chunks = []

            async def send(msg):
                if msg.get("type") == "http.response.body":
                    chunks.append(msg.get("body", b""))

            await resp.stream_response(send)
            assert b"429" in b"".join(chunks)
        else:
            with pytest.raises(HTTPException) as exc_out:
                await api_gem.handle_gemini_generate_content(MODEL, _req(), client, stream=False)
            assert exc_out.value.status_code == 429
        cd = rotator.get_account_stats("acc_one").get_cooldown_remaining(MODEL)
        assert min_cd <= cd <= max_cd, f"{path_kind} hdr={header_val} got cd={cd}"
    finally:
        current_usage.reset(t_u)
        family_route.reset(t_r)
        usage.close()
        bindings.close()


def _install_429_transport(
    monkeypatch,
    transport,
    path_kind: str,
    resp_headers: dict[str, str],
    body_bytes: bytes,
    *,
    interrupt: bool = False,
) -> dict[str, int]:
    import base64

    import httpx

    calls = {"count": 0}
    if path_kind.startswith("http_"):
        class FakeHTTPResponse:
            status_code = 429
            headers = httpx.Headers(resp_headers)

            async def aiter_bytes(self):
                if body_bytes:
                    yield body_bytes
                if interrupt:
                    raise httpx.ReadError("simulated mid-body disconnect")

            async def aclose(self):
                return None

        class FakeHTTPClient:
            def build_request(self, method, url, headers=None, content=None):
                return httpx.Request(method, url, headers=headers, content=content)

            async def send(self, _req, stream=False):
                calls["count"] += 1
                if interrupt:
                    return FakeHTTPResponse()
                return httpx.Response(429, headers=resp_headers, content=body_bytes)

            async def post(self, _url, headers=None, content=None):
                calls["count"] += 1
                return httpx.Response(429, headers=resp_headers, content=body_bytes)

        async def _fake_get_client():
            return FakeHTTPClient()

        monkeypatch.setattr(transport, "_get_client", _fake_get_client)
        monkeypatch.setattr(transport, "_resolve_ipc_process", lambda *_a, **_kw: None)
    else:
        b64 = base64.b64encode(body_bytes).decode("ascii")

        class FakeIPC:
            async def request(self, _method, _params, timeout=None):
                calls["count"] += 1
                return {
                    "id": 1,
                    "ok": False,
                    "status": 429,
                    "headers": resp_headers,
                    "body": b64,
                    "error": "unexpected EOF" if interrupt else "http 429",
                }

            async def stream_request(self, _method, _params, timeout=None):
                calls["count"] += 1
                yield {
                    "id": 1,
                    "event": "response",
                    "ok": True,
                    "status": 429,
                    "headers": resp_headers,
                }
                if b64:
                    yield {"id": 1, "event": "chunk", "ok": True, "data": b64}
                if interrupt:
                    yield {
                        "id": 1,
                        "event": "error",
                        "ok": False,
                        "status": 429,
                        "error": "unexpected EOF",
                    }
                else:
                    yield {"id": 1, "event": "done", "ok": True}

        transport._use_ipc = True
        transport._ipc_process = FakeIPC()
        monkeypatch.setattr(
            transport, "_resolve_ipc_process", lambda *_a, **_kw: transport._ipc_process
        )
    return calls


async def _run_generation_expect_429(api_gem, client, is_stream: bool) -> str:
    if is_stream:
        resp = await api_gem.handle_gemini_generate_content(
            MODEL, _req(), client, stream=True
        )
        chunks = []

        async def send(msg):
            if msg.get("type") == "http.response.body":
                chunks.append(msg.get("body", b""))

        await resp.stream_response(send)
        raw_out = b"".join(chunks).decode("utf-8", errors="replace")
        assert "429" in raw_out
        assert '"code": 500' not in raw_out and '"code":500' not in raw_out
        return raw_out
    with pytest.raises(HTTPException) as exc_out:
        await api_gem.handle_gemini_generate_content(
            MODEL, _req(), client, stream=False
        )
    assert exc_out.value.status_code == 429
    detail = exc_out.value.detail
    if isinstance(detail, dict):
        return str(detail.get("message") or "")
    return str(detail)


@pytest.mark.parametrize("path_kind", ["http_unary", "http_stream", "ipc_unary", "ipc_stream"])
@pytest.mark.parametrize(
    "header_val",
    [
        "999999999999",
        "1e20",
        "Sun, 06 Nov 1994 08:49:37 +9999999999999",
        "Fri, 31 Dec 9999 23:59:59 GMT",
        "12.5",
        "+120",
    ],
)
@pytest.mark.asyncio
async def test_abnormal_retry_after_header_falls_back_safely_and_persists(
    tmp_path: Path,
    monkeypatch,
    path_kind: str,
    header_val: str,
):
    import json as _json
    import time as _time

    from aistudio_api.application import (
        account_orchestrator,
        api_service_gemini as api_gem,
    )
    from aistudio_api.application.account_rotator import AccountStats

    tmp_path.mkdir(parents=True, exist_ok=True)
    bindings, binding, route, rotator, transport, client = _make_family_transport_env(
        tmp_path, monkeypatch
    )
    calls = _install_429_transport(
        monkeypatch,
        transport,
        path_kind,
        {"retry-after": header_val, "content-type": "text/plain"},
        b"rate limited",
    )
    usage = Usage(bindings.db, binding.version)
    t_r = family_route.set(route)
    t_u = current_usage.set(usage)
    try:
        msg = await _run_generation_expect_429(
            api_gem, client, path_kind.endswith("_stream")
        )
        assert calls["count"] == 1
        assert "每日" not in msg
        daily_count = bindings.db.execute("SELECT count(*) FROM daily_limits").fetchone()[0]
        assert daily_count == 0

        stats = rotator.get_account_stats("acc_one")
        cd = stats.get_cooldown_remaining(MODEL)
        assert 1.0 <= cd <= 65.0

        # JSON round-trip and cross-day reset must keep valid bounded state.
        restored = AccountStats.from_dict(_json.loads(_json.dumps(stats.to_dict())))
        restored.daily_date_la = "2020-01-01"
        restored._check_date_reset("2099-01-01")
        rotator._stats["acc_one"] = restored

        if restored.get_cooldown_remaining(MODEL) > 0:
            with pytest.raises(HTTPException) as blocked:
                await account_orchestrator.ensure_active_account(0, model=MODEL)
            assert blocked.value.status_code == 429
            assert "当前额度受限" in str(blocked.value.detail)
            assert "每日" not in str(blocked.value.detail)

        for entry in restored.daily_models.values():
            entry.cooldown_until = _time.time() - 1.0
        assert restored.is_available(MODEL) is True
    finally:
        current_usage.reset(t_u)
        family_route.reset(t_r)
        usage.close()
        bindings.close()


@pytest.mark.parametrize(
    "bad_until",
    [
        999999999999.0,
        1e20,
        "inf",
        "nan",
    ],
)
def test_corrupted_persisted_cooldown_and_quota_message_are_safe(bad_until):
    import time as _time

    from aistudio_api.application.account_orchestrator import quota_message
    from aistudio_api.application.account_rotator import AccountRotator, AccountStats

    raw_until = (
        _time.time() + bad_until if isinstance(bad_until, float) else bad_until
    )
    stats = AccountStats.from_dict(
        {
            "account_id": "acc_bad",
            "daily_models": {
                MODEL: {
                    "cooldown_until": raw_until,
                    "last_limit_retry_after": raw_until,
                    "last_limit_unit": "unknown",
                }
            },
        }
    )
    assert stats.is_available(MODEL) is True
    assert stats.get_cooldown_remaining(MODEL) == 0.0
    metrics = AccountRotator.build_model_quota_metrics(
        "Ultra", MODEL, stats.daily_models[MODEL]
    )
    assert metrics["cooldown_remaining"] == 0
    assert metrics["cooldown_until"] is None

    for wait in (999999999999.0, 1e20, float("inf"), float("nan")):
        text = quota_message(MODEL, wait, "unknown", "unknown")
        assert "请稍后重试" in text


@pytest.mark.asyncio
async def test_trusted_body_reset_wins_over_abnormal_retry_after_header(
    tmp_path: Path,
    monkeypatch,
):
    from aistudio_api.application import api_service_gemini as api_gem

    tmp_path.mkdir(parents=True, exist_ok=True)
    bindings, binding, route, rotator, transport, client = _make_family_transport_env(
        tmp_path, monkeypatch
    )
    body_bytes = (
        b"You've reached your usage limit for this model "
        b"(resets in 8 hours, 56 minutes)."
    )
    calls = _install_429_transport(
        monkeypatch,
        transport,
        "http_unary",
        {"retry-after": "999999999999", "content-type": "text/plain"},
        body_bytes,
    )
    usage = Usage(bindings.db, binding.version)
    t_r = family_route.set(route)
    t_u = current_usage.set(usage)
    try:
        msg = await _run_generation_expect_429(api_gem, client, is_stream=False)
        assert calls["count"] == 1
        assert "每日" in msg
        cd = rotator.get_account_stats("acc_one").get_cooldown_remaining(MODEL)
        assert 32140.0 <= cd <= 32170.0
        daily_count = bindings.db.execute("SELECT count(*) FROM daily_limits").fetchone()[0]
        assert daily_count == 1
    finally:
        current_usage.reset(t_u)
        family_route.reset(t_r)
        usage.close()
        bindings.close()


@pytest.mark.parametrize("path_kind", ["http_unary", "http_stream", "ipc_unary", "ipc_stream"])
@pytest.mark.parametrize("interrupt", [False, True])
@pytest.mark.parametrize(
    ("body_bytes", "expect_daily"),
    [
        (b"Too many requests per minute", False),
        (b"rate limited", False),
        (b"", False),
        (b"Daily request limit exceeded", True),
    ],
)
@pytest.mark.asyncio
async def test_retry_after_3600_separates_wait_from_daily_quota(
    tmp_path: Path,
    monkeypatch,
    path_kind: str,
    interrupt: bool,
    body_bytes: bytes,
    expect_daily: bool,
):
    import time as _time

    from aistudio_api.application import api_service_gemini as api_gem
    from aistudio_api.family.quota_pools import QuotaPools
    from aistudio_api.family.quota_status import quota_status

    tmp_path.mkdir(parents=True, exist_ok=True)
    bindings, binding, route, rotator, transport, client = _make_family_transport_env(
        tmp_path, monkeypatch
    )
    calls = _install_429_transport(
        monkeypatch,
        transport,
        path_kind,
        {"retry-after": "3600", "content-type": "text/plain"},
        body_bytes,
        interrupt=interrupt,
    )
    usage = Usage(bindings.db, binding.version)
    t_r = family_route.set(route)
    t_u = current_usage.set(usage)
    try:
        msg = await _run_generation_expect_429(
            api_gem, client, path_kind.endswith("_stream")
        )
        assert calls["count"] == 1
        cd = rotator.get_account_stats("acc_one").get_cooldown_remaining(MODEL)
        assert 3550.0 <= cd <= 3605.0, f"{path_kind} interrupt={interrupt} body={body_bytes!r} cd={cd}"

        daily_count = bindings.db.execute("SELECT count(*) FROM daily_limits").fetchone()[0]
        assert daily_count == (1 if expect_daily else 0)
        if expect_daily:
            assert "每日" in msg
        else:
            assert "每日" not in msg

        stats = rotator.get_account_stats("acc_one")
        daily_snapshot = {
            "acc_one": {k: v.to_dict() for k, v in stats.daily_models.items()}
        }
        bindings.db.execute("BEGIN")
        try:
            qs = quota_status(
                bindings.db,
                QuotaPools.load(),
                2,
                [MODEL],
                int(_time.time() * 1000),
                {"acc_one": "Ultra"},
                daily_snapshot,
            )
        finally:
            bindings.db.execute("ROLLBACK")
        pool_info = next(iter(qs["pools"].values()))
        if expect_daily:
            assert pool_info["daily_cooldown"] is not None
        else:
            assert pool_info["daily_cooldown"] is None
    finally:
        current_usage.reset(t_u)
        family_route.reset(t_r)
        usage.close()
        bindings.close()


def _make_gemini_details_429_body(
    *,
    metric: str,
    period: str | None,
    description: str,
    reset_ts: int | None,
    sparse: bool = False,
) -> bytes:
    import json as _json

    icb: list[object] = [f"models/{MODEL}", description, None, metric]
    if period is not None:
        icb.append(period)
    if sparse:
        payload: list[object] = [{29: [{1: [icb]}]}]
        if reset_ts is not None:
            payload[0][33] = [reset_ts, 0]  # type: ignore[index]
    else:
        payload_fields: list[object] = [None] * 40
        payload_fields[28] = [[icb]]
        if reset_ts is not None:
            payload_fields[32] = [reset_ts, 0]
        payload = payload_fields
    return _json.dumps(
        [
            8,
            "Quota exceeded.",
            [
                [
                    "type.googleapis.com/google.internal.alkali.applications.makersuite.v1.GeminiApiErrorDetails",
                    payload,
                ]
            ],
        ]
    ).encode("utf-8")


async def _assert_429_period_and_reload(
    tmp_path: Path,
    monkeypatch,
    *,
    path_kind: str,
    interrupt: bool,
    headers: dict[str, str],
    body_bytes: bytes,
    min_cd: float,
    max_cd: float,
    expect_daily: bool,
    expect_minute_msg: bool = False,
) -> None:
    import json as _json
    import time as _time

    from aistudio_api.application import (
        account_orchestrator,
        api_service_gemini as api_gem,
    )
    from aistudio_api.application.account_rotator import AccountStats
    from aistudio_api.family.quota_pools import QuotaPools
    from aistudio_api.family.quota_status import quota_status

    tmp_path.mkdir(parents=True, exist_ok=True)
    bindings, binding, route, rotator, transport, client = _make_family_transport_env(
        tmp_path, monkeypatch
    )
    calls = _install_429_transport(
        monkeypatch,
        transport,
        path_kind,
        headers,
        body_bytes,
        interrupt=interrupt,
    )
    usage = Usage(bindings.db, binding.version)
    t_r = family_route.set(route)
    t_u = current_usage.set(usage)
    try:
        msg = await _run_generation_expect_429(
            api_gem, client, path_kind.endswith("_stream")
        )
        assert calls["count"] == 1
        stats = rotator.get_account_stats("acc_one")
        cd = stats.get_cooldown_remaining(MODEL)
        assert min_cd <= cd <= max_cd, f"{path_kind} interrupt={interrupt} cd={cd}"

        daily_count = bindings.db.execute("SELECT count(*) FROM daily_limits").fetchone()[0]
        assert daily_count == (1 if expect_daily else 0)
        if expect_daily:
            assert "每日" in msg
        else:
            assert "每日" not in msg
            if expect_minute_msg:
                assert "短时间内请求过多" in msg

        # Verify persisted JSON reload and subsequent blocked message.
        restored = AccountStats.from_dict(_json.loads(_json.dumps(stats.to_dict())))
        rotator._stats["acc_one"] = restored
        with pytest.raises(HTTPException) as blocked:
            await account_orchestrator.ensure_active_account(0, model=MODEL)
        assert blocked.value.status_code == 429
        reloaded_msg = str(blocked.value.detail)
        if expect_daily:
            assert "每日" in reloaded_msg
        else:
            assert "每日" not in reloaded_msg
            if expect_minute_msg:
                assert "短时间内请求过多" in reloaded_msg

        daily_snapshot = {
            "acc_one": {k: v.to_dict() for k, v in restored.daily_models.items()}
        }
        bindings.db.execute("BEGIN")
        try:
            qs = quota_status(
                bindings.db,
                QuotaPools.load(),
                2,
                [MODEL],
                int(_time.time() * 1000),
                {"acc_one": "Ultra"},
                daily_snapshot,
            )
        finally:
            bindings.db.execute("ROLLBACK")
        pool_info = next(iter(qs["pools"].values()))
        if expect_daily:
            assert pool_info["daily_cooldown"] is not None
        else:
            assert pool_info["daily_cooldown"] is None

        for entry in restored.daily_models.values():
            entry.cooldown_until = _time.time() - 1.0
        assert restored.is_available(MODEL) is True
    finally:
        current_usage.reset(t_u)
        family_route.reset(t_r)
        usage.close()
        bindings.close()


@pytest.mark.parametrize("path_kind", ["http_unary", "http_stream", "ipc_unary", "ipc_stream"])
@pytest.mark.parametrize("interrupt", [False, True])
@pytest.mark.asyncio
async def test_minute_usage_limit_text_beats_legacy_daily_and_3600_header(
    tmp_path: Path,
    monkeypatch,
    path_kind: str,
    interrupt: bool,
):
    await _assert_429_period_and_reload(
        tmp_path,
        monkeypatch,
        path_kind=path_kind,
        interrupt=interrupt,
        headers={"retry-after": "3600", "content-type": "text/plain"},
        body_bytes=b"Requests per minute usage limit exceeded (resets in 2 minutes).",
        min_cd=115.0,
        max_cd=125.0,
        expect_daily=False,
        expect_minute_msg=True,
    )


@pytest.mark.parametrize("path_kind", ["http_unary", "http_stream", "ipc_unary", "ipc_stream"])
@pytest.mark.parametrize("interrupt", [False, True])
@pytest.mark.asyncio
async def test_gemini_details_per_minute_with_reset_timestamp_stays_minute(
    tmp_path: Path,
    monkeypatch,
    path_kind: str,
    interrupt: bool,
):
    import time as _time

    body = _make_gemini_details_429_body(
        metric="generativelanguage.googleapis.com/generate_requests_per_model_per_user",
        period="PerMinute",
        description="",
        reset_ts=int(_time.time()) + 3600,
    )
    await _assert_429_period_and_reload(
        tmp_path,
        monkeypatch,
        path_kind=path_kind,
        interrupt=interrupt,
        headers={"content-type": "application/json"},
        body_bytes=body,
        min_cd=3550.0,
        max_cd=3605.0,
        expect_daily=False,
        expect_minute_msg=True,
    )


@pytest.mark.asyncio
async def test_gemini_details_period_controls(tmp_path: Path, monkeypatch):
    import time as _time

    from aistudio_api.domain.errors import parse_quota_error_info

    # PerMinute + 90s Field 33 timestamp -> minute, 0 daily_limits.
    body_min_90 = _make_gemini_details_429_body(
        metric="generativelanguage.googleapis.com/generate_requests_per_model_per_user",
        period="PerMinute",
        description="",
        reset_ts=int(_time.time()) + 90,
    )
    info_90 = parse_quota_error_info("Quota exceeded.", body_min_90.decode("utf-8"))
    assert info_90.unit == "minute"
    assert info_90.is_daily is False
    await _assert_429_period_and_reload(
        tmp_path / "min90",
        monkeypatch,
        path_kind="ipc_unary",
        interrupt=False,
        headers={"content-type": "application/json"},
        body_bytes=body_min_90,
        min_cd=85.0,
        max_cd=95.0,
        expect_daily=False,
        expect_minute_msg=True,
    )

    # PerMinute without Field 33 -> minute, 0 daily_limits.
    body_min_no_ts = _make_gemini_details_429_body(
        metric="generativelanguage.googleapis.com/generate_requests_per_model_per_user",
        period="PerMinute",
        description="",
        reset_ts=None,
    )
    info_no_ts = parse_quota_error_info(
        "Quota exceeded.", body_min_no_ts.decode("utf-8")
    )
    assert info_no_ts.unit == "minute"
    assert info_no_ts.is_daily is False
    await _assert_429_period_and_reload(
        tmp_path / "min_nots",
        monkeypatch,
        path_kind="ipc_unary",
        interrupt=False,
        headers={"content-type": "application/json"},
        body_bytes=body_min_no_ts,
        min_cd=1.0,
        max_cd=65.0,
        expect_daily=False,
        expect_minute_msg=True,
    )

    # Control: PerDay + Field 33 (+3600s) -> daily, 1 daily_limits.
    body_day = _make_gemini_details_429_body(
        metric="generativelanguage.googleapis.com/generate_requests_per_model_per_user",
        period="PerDay",
        description="",
        reset_ts=int(_time.time()) + 3600,
    )
    await _assert_429_period_and_reload(
        tmp_path / "day3600",
        monkeypatch,
        path_kind="ipc_unary",
        interrupt=False,
        headers={"content-type": "application/json"},
        body_bytes=body_day,
        min_cd=3550.0,
        max_cd=3605.0,
        expect_daily=True,
    )

    # Control: sparse GeminiApiErrorDetails without period -> daily, 1 daily_limits.
    body_sparse = _make_gemini_details_429_body(
        metric="generativelanguage.googleapis.com/generate_requests_per_model_per_user",
        period=None,
        description="",
        reset_ts=int(_time.time()) + 1200,
        sparse=True,
    )
    await _assert_429_period_and_reload(
        tmp_path / "sparse",
        monkeypatch,
        path_kind="ipc_unary",
        interrupt=False,
        headers={"content-type": "application/json"},
        body_bytes=body_sparse,
        min_cd=1190.0,
        max_cd=1205.0,
        expect_daily=True,
    )

    # Control: 8h 56m usage limit reset message -> daily, 1 daily_limits.
    await _assert_429_period_and_reload(
        tmp_path / "usage8h56m",
        monkeypatch,
        path_kind="ipc_unary",
        interrupt=False,
        headers={"content-type": "text/plain"},
        body_bytes=(
            b"You've reached your usage limit for this model "
            b"(resets in 8 hours, 56 minutes)."
        ),
        min_cd=32140.0,
        max_cd=32170.0,
        expect_daily=True,
    )


@pytest.mark.parametrize("path_kind", ["http_unary", "http_stream", "ipc_unary", "ipc_stream"])
@pytest.mark.parametrize("interrupt", [False, True])
@pytest.mark.parametrize(
    "body_bytes",
    [
        b"Rate limited. Try again in 1 hour.",
        b"Rate limited. Please retry in 3600s.",
    ],
)
@pytest.mark.asyncio
async def test_wait_only_hour_and_seconds_messages_stay_non_daily(
    tmp_path: Path,
    monkeypatch,
    path_kind: str,
    interrupt: bool,
    body_bytes: bytes,
):
    await _assert_429_period_and_reload(
        tmp_path,
        monkeypatch,
        path_kind=path_kind,
        interrupt=interrupt,
        headers={"content-type": "text/plain"},
        body_bytes=body_bytes,
        min_cd=3550.0,
        max_cd=3605.0,
        expect_daily=False,
    )


@pytest.mark.parametrize("path_kind", ["http_unary", "http_stream", "ipc_unary", "ipc_stream"])
@pytest.mark.parametrize("interrupt", [False, True])
@pytest.mark.parametrize(
    ("body_retry_delay", "header_val", "min_cd", "max_cd"),
    [
        ("15s", "3600", 10.0, 20.0),
        ("999999999999s", "1234", 1200.0, 1240.0),
        ("700000s", "1234", 1200.0, 1240.0),
        ("999999999999s", "999999999999", 1.0, 65.0),
    ],
)
@pytest.mark.asyncio
async def test_invalid_body_retry_delay_falls_back_to_valid_retry_after_header(
    tmp_path: Path,
    monkeypatch,
    path_kind: str,
    interrupt: bool,
    body_retry_delay: str,
    header_val: str,
    min_cd: float,
    max_cd: float,
):
    import json as _json

    body_bytes = _json.dumps(
        {
            "error": {
                "message": "rate limited",
                "details": [{"retryDelay": body_retry_delay}],
            }
        }
    ).encode("utf-8")
    await _assert_429_period_and_reload(
        tmp_path,
        monkeypatch,
        path_kind=path_kind,
        interrupt=interrupt,
        headers={"retry-after": header_val, "content-type": "application/json"},
        body_bytes=body_bytes,
        min_cd=min_cd,
        max_cd=max_cd,
        expect_daily=False,
    )


def test_resolve_is_daily_quota_respects_minute_marker():
    from aistudio_api.application.error_classifier import (
        is_daily_quota_message,
        resolve_is_daily_quota,
    )
    from aistudio_api.domain.errors import QuotaErrorInfo

    msg = "Requests per minute usage limit exceeded (resets in 2 minutes)."
    assert is_daily_quota_message(msg) is False
    assert (
        resolve_is_daily_quota(
            QuotaErrorInfo(unit="minute", is_daily=False, retry_after_seconds=120.0),
            "usage limit resets in 2 minutes",
        )
        is False
    )
    assert (
        resolve_is_daily_quota(
            QuotaErrorInfo(unit="day", is_daily=True, retry_after_seconds=3600.0),
            "rate limited",
        )
        is True
    )


def test_first_token_redraw_state_lifecycle_and_gates(monkeypatch):
    monkeypatch.delenv("FAMILY_FIRST_TIMEOUT_MAX_REDRAWS", raising=False)
    assert first_timeout_max_redraws() == 2

    state = FirstTokenRedrawState()
    assert state.max_redraws == 2
    assert state.used == 0

    # plan() is pure and does not consume budget
    assert state.plan(remaining_budget_s=60.0) == 2.0
    assert state.used == 0

    # Applies to all members by default when group_retry_enabled=True
    assert state.decide(remaining_budget_s=60.0) == 2.0
    assert state.used == 1
    assert state.decide(remaining_budget_s=60.0) == 3.0
    assert state.used == 2

    # Exhausted after 2 redraws (3 total attempts)
    assert state.plan(remaining_budget_s=60.0) is None
    assert state.decide(remaining_budget_s=60.0) is None
    with pytest.raises(ValueError, match="exhausted"):
        state.commit()

    # Blocked by admin group switch, seen=True, client_emitted=True
    fresh = FirstTokenRedrawState()
    assert fresh.decide(group_retry_enabled=False, remaining_budget_s=60.0) is None
    assert fresh.decide(seen=True, remaining_budget_s=60.0) is None
    assert fresh.decide(client_emitted=True, remaining_budget_s=60.0) is None
    assert fresh.used == 0

    # Blocked when remaining_budget_s <= delay + 15.0
    assert fresh.decide(remaining_budget_s=17.0) is None
    assert fresh.decide(remaining_budget_s=17.1) == 2.0
    assert fresh.decide(remaining_budget_s=18.0) is None
    assert fresh.decide(remaining_budget_s=18.1) == 3.0

    # Env override 0 disables redraws
    monkeypatch.setenv("FAMILY_FIRST_TIMEOUT_MAX_REDRAWS", "0")
    disabled = FirstTokenRedrawState()
    assert disabled.max_redraws == 0
    assert disabled.decide(remaining_budget_s=120.0) is None

    # Invalid env falls back to default 2
    monkeypatch.setenv("FAMILY_FIRST_TIMEOUT_MAX_REDRAWS", "invalid")
    assert first_timeout_max_redraws() == 2


def test_legacy_db_migrates_new_prefs_columns_and_and_semantics(tmp_path: Path):
    import sqlite3

    db_path = tmp_path / "legacy_family.db"
    db = open_database(db_path)
    db.close()

    # Simulate an older schema before the two new columns existed.
    conn = sqlite3.connect(db_path)
    with conn:
        conn.execute("DROP TABLE group_prefs")
        conn.execute("DROP TABLE member_prefs")
        conn.execute(
            """CREATE TABLE group_prefs (
                id INTEGER PRIMARY KEY CHECK(id=1),
                retry_enabled INTEGER NOT NULL DEFAULT 1 CHECK(retry_enabled IN (0,1)),
                inject_enabled INTEGER NOT NULL DEFAULT 1 CHECK(inject_enabled IN (0,1)),
                updated_ns INTEGER NOT NULL DEFAULT 0
            )"""
        )
        conn.execute(
            "INSERT INTO group_prefs(id, retry_enabled, inject_enabled, updated_ns) VALUES(1, 0, 1, 10)"
        )
        conn.execute(
            """CREATE TABLE member_prefs (
                member INTEGER PRIMARY KEY,
                retry_mode TEXT NOT NULL DEFAULT 'off' CHECK(retry_mode IN ('off','safe','aggressive')),
                inject_enabled INTEGER NOT NULL DEFAULT 0 CHECK(inject_enabled IN (0,1)),
                inject_position TEXT NOT NULL DEFAULT 'user_tail' CHECK(inject_position IN ('user_tail','system_suffix','system_prefix')),
                inject_text TEXT NOT NULL DEFAULT '',
                inject_skip_non_stream INTEGER NOT NULL DEFAULT 1 CHECK(inject_skip_non_stream IN (0,1)),
                updated_ns INTEGER NOT NULL DEFAULT 0
            )"""
        )
        conn.execute(
            "INSERT INTO member_prefs(member, retry_mode, inject_enabled, inject_position, inject_text, inject_skip_non_stream, updated_ns) "
            "VALUES(2, 'safe', 0, 'user_tail', '', 1, 10)"
        )
    conn.close()

    # Re-opening migrates both tables idempotently and defaults new toggles to True (1)
    migrated = open_database(db_path)
    try:
        gp = get_group_prefs(migrated)
        assert gp.retry_enabled is False
        assert gp.inject_enabled is True
        assert gp.first_token_redraw_enabled is True
        assert gp.auto_continue_enabled is True
        mp = get_member_prefs(migrated, 2)
        assert mp.retry_mode == "safe"
        assert mp.first_token_redraw_enabled is True
        assert mp.auto_continue_enabled is False

        # Effective semantics = group AND member
        set_group_prefs(
            migrated,
            retry_enabled=True,
            inject_enabled=True,
            first_token_redraw_enabled=False,
            auto_continue_enabled=True,
        )
        set_member_prefs(
            migrated,
            2,
            retry_mode="safe",
            inject_enabled=False,
            inject_position="user_tail",
            inject_text="",
            inject_skip_non_stream=True,
            first_token_redraw_enabled=True,
            auto_continue_enabled=False,
        )
        eff = get_effective_prefs(migrated, 2)
        assert eff.first_token_redraw_enabled is False
        assert eff.auto_continue_enabled is False
        assert eff.group_first_token_redraw_enabled is False
        assert eff.group_auto_continue_enabled is True

        # Legacy callers omitting the new kwargs preserve existing DB values
        gp2 = set_group_prefs(migrated, retry_enabled=False, inject_enabled=False)
        assert gp2.first_token_redraw_enabled is False
        assert gp2.auto_continue_enabled is True
        mp2 = set_member_prefs(
            migrated,
            2,
            retry_mode="off",
            inject_enabled=False,
            inject_position="user_tail",
            inject_text="",
            inject_skip_non_stream=True,
        )
        assert mp2.first_token_redraw_enabled is True
        assert mp2.auto_continue_enabled is False
    finally:
        migrated.close()
