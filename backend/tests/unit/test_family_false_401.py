"""Unit tests preventing false session_expired isolation on long-queue 401s."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from aistudio_api.api.state import runtime_state
from aistudio_api.application import retry_executor
from aistudio_api.domain.errors import SessionExpiredError
from aistudio_api.family.sessions import current as family_route


def _setup_env(tmp_path, monkeypatch, *, probe_result, rotate_result=None):
    auth_file = tmp_path / "auth.json"
    auth_file.write_text("{}", encoding="utf-8")
    account = SimpleNamespace(id="acc-test-1", cookie_id="ck-1")
    expired_calls: list[tuple[str, str | None]] = []

    fake_rotator = SimpleNamespace(
        record_session_expired=lambda aid, model=None: expired_calls.append((aid, model))
    )
    fake_svc = SimpleNamespace(
        get_account=lambda aid: account if aid == account.id else None,
        get_account_auth_path=lambda _aid: auth_file,
        is_cookie_generation_current=lambda _aid, _cid: True,
        rotate_account_cookies=AsyncMock(
            return_value=rotate_result
            if rotate_result is not None
            else {"ok": True, "cookies": {"__Secure-1PSIDTS": "ts1"}, "updated": []}
        ),
    )
    monkeypatch.setattr(runtime_state, "account_service", fake_svc)
    monkeypatch.setattr(runtime_state, "rotator", fake_rotator)
    monkeypatch.setattr(
        retry_executor.cookie_parser,
        "load_cookies_from_auth_file",
        lambda _p: {"__Secure-1PSIDTS": "ts1"},
    )
    probe_mock = AsyncMock(return_value=probe_result)
    monkeypatch.setattr(
        retry_executor.cookie_parser, "probe_aistudio_session", probe_mock
    )
    route = SimpleNamespace(
        binding=SimpleNamespace(account=account.id),
        client=SimpleNamespace(session=object()),
    )
    return route, expired_calls, probe_mock, fake_svc


@pytest.mark.asyncio
async def test_family_buffered_401_probes_and_skips_isolation_when_alive(
    tmp_path, monkeypatch
):
    route, expired_calls, probe_mock, fake_svc = _setup_env(
        tmp_path,
        monkeypatch,
        probe_result=(True, "ok"),
        rotate_result={
            "ok": True,
            "cookies": {"__Secure-1PSIDTS": "ts2"},
            "updated": ["__Secure-1PSIDTS"],
        },
    )
    token = family_route.set(route)
    try:
        with pytest.raises(HTTPException) as exc_info:
            await retry_executor.handle_attempt_exception(
                exc=SessionExpiredError("HTTP 401: missing credential"),
                attempt=0,
                model_path="gemini-4-carbon",
                normalized_model="gemini-4-carbon",
                request_ctx=None,
                has_yielded_data=True,
                endpoint="streamGenerateContent",
                stream=True,
                duration_ms=320000.0,
            )
    finally:
        family_route.reset(token)

    probe_mock.assert_awaited_once()
    fake_svc.rotate_account_cookies.assert_awaited_once()
    assert expired_calls == []
    assert exc_info.value.status_code == 503
    assert "上游排队等待过久" in exc_info.value.detail["message"]


@pytest.mark.asyncio
async def test_family_native_401_alive_without_rotation_returns_503(
    tmp_path, monkeypatch
):
    route, expired_calls, probe_mock, _ = _setup_env(
        tmp_path,
        monkeypatch,
        probe_result=(True, "ok"),
        rotate_result={"ok": True, "cookies": {"__Secure-1PSIDTS": "ts1"}, "updated": []},
    )
    token = family_route.set(route)
    try:
        with pytest.raises(HTTPException) as exc_info:
            await retry_executor.handle_attempt_exception(
                exc=SessionExpiredError("HTTP 401: missing credential"),
                attempt=0,
                model_path="gemini-4-carbon",
                normalized_model="gemini-4-carbon",
                request_ctx=None,
                has_yielded_data=False,
                endpoint="streamGenerateContent",
                stream=True,
                duration_ms=120000.0,
            )
    finally:
        family_route.reset(token)

    probe_mock.assert_awaited_once()
    assert expired_calls == []
    assert exc_info.value.status_code == 503


@pytest.mark.asyncio
async def test_family_buffered_401_isolates_when_probe_dead(tmp_path, monkeypatch):
    route, expired_calls, probe_mock, _ = _setup_env(
        tmp_path,
        monkeypatch,
        probe_result=(False, "login_redirect"),
    )
    token = family_route.set(route)
    try:
        with pytest.raises(HTTPException) as exc_info:
            await retry_executor.handle_attempt_exception(
                exc=SessionExpiredError("HTTP 401: missing credential"),
                attempt=0,
                model_path="gemini-4-carbon",
                normalized_model="gemini-4-carbon",
                request_ctx=None,
                has_yielded_data=True,
                endpoint="streamGenerateContent",
                stream=True,
                duration_ms=320000.0,
            )
    finally:
        family_route.reset(token)

    probe_mock.assert_awaited_once()
    assert expired_calls == [("acc-test-1", "gemini-4-carbon")]
    assert exc_info.value.status_code == 401


@pytest.mark.asyncio
async def test_cookie_rotation_loop_targets_family_client_session(tmp_path, monkeypatch):
    import asyncio

    from aistudio_api.application import background_tasks

    auth_a = tmp_path / "a.json"
    auth_b = tmp_path / "b.json"
    auth_a.write_text("{}", encoding="utf-8")
    auth_b.write_text("{}", encoding="utf-8")
    acc_a = SimpleNamespace(
        id="acc_a", enabled=True, last_rotated_at=0.0, cookie_id="ck_a"
    )
    acc_b = SimpleNamespace(
        id="acc_b", enabled=True, last_rotated_at=0.0, cookie_id="ck_b"
    )
    account_store = SimpleNamespace(
        list_accounts=lambda: [acc_a, acc_b],
        get_auth_path=lambda aid: auth_a if aid == "acc_a" else auth_b,
    )
    seen_sessions: list[tuple[str, object]] = []

    async def fake_rotate(aid, session, **_kwargs):
        seen_sessions.append((aid, session))
        return {"ok": True, "status": 200, "cookies": {"__Secure-1PSIDTS": "ts_new"}}

    account_service = SimpleNamespace(
        rotate_account_cookies=fake_rotate,
        is_cookie_generation_current=lambda _aid, _cid: True,
    )
    rotator = SimpleNamespace(get_account_stats=lambda _aid: None)
    global_session = object()
    global_client = SimpleNamespace(session=global_session)
    fam_session_a = object()
    fake_family = SimpleNamespace(
        clients={"acc_a": SimpleNamespace(session=fam_session_a)}
    )
    monkeypatch.setattr(
        background_tasks.cookie_parser,
        "load_cookies_from_auth_file",
        lambda _p: {"__Secure-1PSIDTS": "ts"},
    )
    monkeypatch.setattr(
        background_tasks.cookie_parser,
        "compute_session_anchor",
        lambda _c: None,
    )

    sleeps = 0

    async def stop_after_one_pass(_sec):
        nonlocal sleeps
        sleeps += 1
        if sleeps >= 2:
            raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        await background_tasks.cookie_rotation_loop(
            account_store,
            account_service,
            rotator,
            global_client,
            family=fake_family,
            sleep_fn=stop_after_one_pass,
        )
    assert seen_sessions == [("acc_a", fam_session_a), ("acc_b", None)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "probe_result",
    [
        (True, "probe_error:simulated"),
        (True, "http_503"),
        (True, "redirect"),
    ],
)
async def test_family_401_uncertain_probe_never_claims_normal_or_isolates(
    tmp_path, monkeypatch, probe_result
):
    route, expired_calls, probe_mock, fake_svc = _setup_env(
        tmp_path,
        monkeypatch,
        probe_result=probe_result,
        rotate_result={
            "ok": True,
            "cookies": {"__Secure-1PSIDTS": "ts2"},
            "updated": ["__Secure-1PSIDTS"],
        },
    )
    token = family_route.set(route)
    try:
        with pytest.raises(HTTPException) as exc_info:
            await retry_executor.handle_attempt_exception(
                exc=SessionExpiredError("HTTP 401: missing credential"),
                attempt=0,
                model_path="gemini-4-carbon",
                normalized_model="gemini-4-carbon",
                request_ctx=None,
                has_yielded_data=False,
                endpoint="streamGenerateContent",
                stream=True,
                duration_ms=5000.0,
            )
    finally:
        family_route.reset(token)

    probe_mock.assert_awaited_once()
    fake_svc.rotate_account_cookies.assert_not_awaited()
    assert expired_calls == []
    assert exc_info.value.status_code == 503
    msg = exc_info.value.detail["message"]
    assert "登录态正常" not in msg
    assert "复核未完成" in msg


@pytest.mark.asyncio
async def test_family_401_probe_exception_returns_uncertain_503_without_isolation(
    tmp_path, monkeypatch
):
    route, expired_calls, probe_mock, fake_svc = _setup_env(
        tmp_path,
        monkeypatch,
        probe_result=(True, "ok"),
    )
    probe_mock.side_effect = TimeoutError("probe timeout")
    token = family_route.set(route)
    try:
        with pytest.raises(HTTPException) as exc_info:
            await retry_executor.handle_attempt_exception(
                exc=SessionExpiredError("HTTP 401: missing credential"),
                attempt=0,
                model_path="gemini-4-carbon",
                normalized_model="gemini-4-carbon",
                request_ctx=None,
                has_yielded_data=False,
                endpoint="streamGenerateContent",
                stream=True,
                duration_ms=5000.0,
            )
    finally:
        family_route.reset(token)

    probe_mock.assert_awaited_once()
    fake_svc.rotate_account_cookies.assert_not_awaited()
    assert expired_calls == []
    assert exc_info.value.status_code == 503
    msg = exc_info.value.detail["message"]
    assert "登录态正常" not in msg
    assert "复核未完成" in msg


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["signed_out", "no_cookies"])
async def test_family_401_definitive_dead_probe_isolates(
    tmp_path, monkeypatch, reason
):
    route, expired_calls, probe_mock, _ = _setup_env(
        tmp_path,
        monkeypatch,
        probe_result=(False, reason),
    )
    token = family_route.set(route)
    try:
        with pytest.raises(HTTPException) as exc_info:
            await retry_executor.handle_attempt_exception(
                exc=SessionExpiredError("HTTP 401: missing credential"),
                attempt=0,
                model_path="gemini-4-carbon",
                normalized_model="gemini-4-carbon",
                request_ctx=None,
                has_yielded_data=False,
                endpoint="streamGenerateContent",
                stream=True,
                duration_ms=5000.0,
            )
    finally:
        family_route.reset(token)

    probe_mock.assert_awaited_once()
    assert expired_calls == [("acc-test-1", "gemini-4-carbon")]
    assert exc_info.value.status_code == 401


@pytest.mark.asyncio
@pytest.mark.parametrize("has_yielded_data", [False, True])
async def test_family_401_generation_changed_mid_probe_respects_yielded_data(
    tmp_path, monkeypatch, has_yielded_data
):
    from aistudio_api.infrastructure.gateway.session import SessionContext

    route, expired_calls, probe_mock, fake_svc = _setup_env(
        tmp_path,
        monkeypatch,
        probe_result=(True, "ok"),
    )
    auth_file = tmp_path / "acc-test-1" / "auth.json"
    auth_file.parent.mkdir(exist_ok=True)
    auth_file.write_text("{}", encoding="utf-8")
    fake_svc.get_account_auth_path = lambda _aid: auth_file
    current_flag = {"current": True}
    fake_svc.is_cookie_generation_current = lambda _aid, _cid: current_flag["current"]

    async def flip_during_probe(_cdict):
        current_flag["current"] = False
        return (False, "signed_out")

    probe_mock.side_effect = flip_during_probe
    ctx = SessionContext(
        auth_file=str(auth_file),
        auth_user="0",
        cookie_id="ck-old",
    )
    token = family_route.set(route)
    try:
        if has_yielded_data:
            with pytest.raises(HTTPException) as exc_info:
                await retry_executor.handle_attempt_exception(
                    exc=SessionExpiredError("HTTP 401: stale"),
                    attempt=0,
                    model_path="gemini-4-carbon",
                    normalized_model="gemini-4-carbon",
                    request_ctx=ctx,
                    has_yielded_data=True,
                    endpoint="streamGenerateContent",
                    stream=True,
                    duration_ms=5000.0,
                )
            assert exc_info.value.status_code == 503
        else:
            res = await retry_executor.handle_attempt_exception(
                exc=SessionExpiredError("HTTP 401: stale"),
                attempt=0,
                model_path="gemini-4-carbon",
                normalized_model="gemini-4-carbon",
                request_ctx=ctx,
                has_yielded_data=False,
                endpoint="streamGenerateContent",
                stream=True,
                duration_ms=5000.0,
            )
            assert res is True
    finally:
        family_route.reset(token)

    assert expired_calls == []


@pytest.mark.asyncio
async def test_family_post_content_auth_errors_never_replay(tmp_path, monkeypatch):
    from aistudio_api.domain.errors import StaleSessionError
    from aistudio_api.infrastructure.gateway.session import SessionContext

    route, expired_calls, _probe_mock, fake_svc = _setup_env(
        tmp_path,
        monkeypatch,
        probe_result=(True, "ok"),
        rotate_result={
            "ok": True,
            "cookies": {"__Secure-1PSIDTS": "ts2"},
            "updated": ["__Secure-1PSIDTS"],
        },
    )
    auth_file = tmp_path / "acc-test-1" / "auth.json"
    auth_file.parent.mkdir(exist_ok=True)
    auth_file.write_text("{}", encoding="utf-8")
    fake_svc.get_account_auth_path = lambda _aid: auth_file
    ctx = SessionContext(auth_file=str(auth_file), auth_user="0", cookie_id="ck-1")

    token = family_route.set(route)
    try:
        # Even after rotation succeeds, has_yielded_data=True must NOT replay
        with pytest.raises(HTTPException) as exc1:
            await retry_executor.handle_attempt_exception(
                exc=SessionExpiredError("HTTP 401 after content"),
                attempt=0,
                model_path="gemini-4-carbon",
                normalized_model="gemini-4-carbon",
                request_ctx=ctx,
                has_yielded_data=True,
                endpoint="streamGenerateContent",
                stream=True,
                duration_ms=5000.0,
            )
        assert exc1.value.status_code == 503
        assert expired_calls == []

        # StaleSessionError after content must NOT replay
        with pytest.raises(HTTPException) as exc2:
            await retry_executor.handle_attempt_exception(
                exc=StaleSessionError("stale"),
                attempt=0,
                model_path="gemini-4-carbon",
                normalized_model="gemini-4-carbon",
                request_ctx=ctx,
                has_yielded_data=True,
                endpoint="streamGenerateContent",
                stream=True,
                duration_ms=5000.0,
            )
        assert exc2.value.status_code == 503
    finally:
        family_route.reset(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["corrupt_json", "os_error", "missing_path"])
async def test_p1_3_local_cookie_read_failure_never_isolates(tmp_path, monkeypatch, case):
    from aistudio_api.infrastructure.account import cookie_parser as real_cp
    from aistudio_api.infrastructure.gateway.session import SessionContext

    real_loader = real_cp.load_cookies_from_auth_file
    route, expired_calls, probe_mock, fake_svc = _setup_env(
        tmp_path,
        monkeypatch,
        probe_result=(False, "signed_out"),
    )
    monkeypatch.setattr(
        retry_executor.cookie_parser, "load_cookies_from_auth_file", real_loader
    )
    acc_dir = tmp_path / "acc-test-1"
    acc_dir.mkdir(exist_ok=True)
    auth_file = acc_dir / "auth.json"
    if case == "corrupt_json":
        auth_file.write_text("{not-valid-json", encoding="utf-8")
        fake_svc.get_account_auth_path = lambda _aid: auth_file
    elif case == "os_error":
        auth_file.write_text('{"cookies":[{"name":"SID","value":"mock"}]}', encoding="utf-8")
        fake_svc.get_account_auth_path = lambda _aid: auth_file

        def raise_os(_path):
            raise OSError("disk read error")

        monkeypatch.setattr(
            retry_executor.cookie_parser, "load_cookies_from_auth_file", raise_os
        )
    else:
        fake_svc.get_account_auth_path = lambda _aid: None

    ctx = SessionContext(
        auth_file=str(auth_file),
        auth_user="0",
        cookie_id="ck-1",
    )
    token = family_route.set(route)
    try:
        with pytest.raises(HTTPException) as exc_info:
            await retry_executor.handle_attempt_exception(
                exc=SessionExpiredError("HTTP 401 after content"),
                attempt=0,
                model_path="gemini-4-carbon",
                normalized_model="gemini-4-carbon",
                request_ctx=ctx,
                has_yielded_data=True,
                endpoint="streamGenerateContent",
                stream=True,
                duration_ms=5000.0,
            )
    finally:
        family_route.reset(token)

    probe_mock.assert_not_awaited()
    assert expired_calls == []
    assert exc_info.value.status_code == 503
    msg = exc_info.value.detail["message"]
    assert "未标记账号失效" in msg
    if case == "missing_path":
        assert "缺失" in msg
    else:
        assert "读取" in msg


@pytest.mark.asyncio
async def test_p1_3_real_loader_valid_file_signed_out_isolates(tmp_path, monkeypatch):
    from aistudio_api.infrastructure.account import cookie_parser as real_cp
    from aistudio_api.infrastructure.gateway.session import SessionContext

    real_loader = real_cp.load_cookies_from_auth_file
    route, expired_calls, probe_mock, fake_svc = _setup_env(
        tmp_path,
        monkeypatch,
        probe_result=(False, "signed_out"),
    )
    monkeypatch.setattr(
        retry_executor.cookie_parser, "load_cookies_from_auth_file", real_loader
    )
    acc_dir = tmp_path / "acc-test-1"
    acc_dir.mkdir(exist_ok=True)
    auth_file = acc_dir / "auth.json"
    auth_file.write_text(
        '{"cookies":[{"name":"SID","value":"mock1"}]}', encoding="utf-8"
    )
    fake_svc.get_account_auth_path = lambda _aid: auth_file
    ctx = SessionContext(auth_file=str(auth_file), auth_user="0", cookie_id="ck-1")

    token = family_route.set(route)
    try:
        with pytest.raises(HTTPException) as exc_info:
            await retry_executor.handle_attempt_exception(
                exc=SessionExpiredError("HTTP 401 confirmed dead"),
                attempt=0,
                model_path="gemini-4-carbon",
                normalized_model="gemini-4-carbon",
                request_ctx=ctx,
                has_yielded_data=True,
                endpoint="streamGenerateContent",
                stream=True,
                duration_ms=5000.0,
            )
    finally:
        family_route.reset(token)

    probe_mock.assert_awaited_once()
    assert expired_calls == [("acc-test-1", "gemini-4-carbon")]
    assert exc_info.value.status_code == 401
