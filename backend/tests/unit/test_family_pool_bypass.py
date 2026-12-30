"""Unit tests for X-Family-Pool HMAC verification and contributor prefs isolation."""

from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace

from starlette.datastructures import Headers

from aistudio_api.application import response_wrapper as wrapper
from aistudio_api.family.database import open_database
from aistudio_api.family.identity import (
    HEADER,
    POOL_HEADER,
    sign_pool_bypass,
    verify_pool_bypass,
)
from aistudio_api.family.prefs import (
    current_pool_request,
    get_effective_prefs,
    set_group_prefs,
    set_member_prefs,
)
from aistudio_api.family.sessions import Route, bind_request
from aistudio_api.family.sessions import current as current_route
from aistudio_api.api.schemas import (
    GeminiContent,
    GeminiGenerateContentRequest,
    GeminiPart,
)


def _fake_request(raw_headers: list[tuple[str, str]], endpoint_name: str = "stream_generate_content"):
    encoded = [(k.encode("latin-1"), v.encode("latin-1")) for k, v in raw_headers]
    return SimpleNamespace(
        headers=Headers(raw=encoded),
        scope={"endpoint": SimpleNamespace(__name__=endpoint_name)},
        app=SimpleNamespace(state=SimpleNamespace(family=None)),
    )


def test_verify_pool_bypass_signature_and_failures() -> None:
    key = "synthetic-channel-secret-key-01"
    now = 1_700_000_000.0
    sig = sign_pool_bypass(key, 5, ts=int(now))

    req_ok = _fake_request([(POOL_HEADER.lower(), sig)])
    assert verify_pool_bypass(req_ok, key, 5, now=now) is True
    assert verify_pool_bypass(req_ok, key, 5, now=now + 60) is True
    assert verify_pool_bypass(req_ok, key, 5, now=now - 60) is True

    # Cross-member replay blocked
    assert verify_pool_bypass(req_ok, key, 6, now=now) is False
    # Wrong channel key blocked
    assert verify_pool_bypass(req_ok, "wrong-key", 5, now=now) is False
    # Expired past or future (>60s)
    assert verify_pool_bypass(req_ok, key, 5, now=now + 61) is False
    assert verify_pool_bypass(req_ok, key, 5, now=now - 61) is False

    # Missing, empty (New API fallback), malformed, duplicate headers -> False
    for hdrs in [
        [],
        [(POOL_HEADER.lower(), "")],
        [(POOL_HEADER.lower(), "v1.1700000000.bad")],
        [(POOL_HEADER.lower(), sig), (POOL_HEADER.lower(), sig)],
    ]:
        assert verify_pool_bypass(_fake_request(hdrs), key, 5, now=now) is False


def test_pool_request_neutralizes_contributor_prefs_and_injection(tmp_path) -> None:
    db = open_database(tmp_path / "family.db")
    try:
        set_group_prefs(
            db,
            retry_enabled=True,
            inject_enabled=True,
            first_token_redraw_enabled=True,
            auto_continue_enabled=True,
        )
        secret_inject = "CONTRIBUTOR_PRIVATE_INJECT_SENTINEL"
        set_member_prefs(
            db,
            5,
            retry_mode="aggressive",
            inject_enabled=True,
            inject_position="user_tail",
            inject_text=secret_inject,
            inject_skip_non_stream=False,
            first_token_redraw_enabled=False,
            auto_continue_enabled=True,
        )

        # Normal member request keeps personal prefs untouched
        normal = get_effective_prefs(db, 5)
        assert normal.inject_enabled is True
        assert normal.inject_text == secret_inject
        assert normal.retry_mode == "aggressive"
        assert normal.auto_continue_enabled is True
        assert normal.first_token_redraw_enabled is False

        # Pool request suppresses personal injection, retry_mode, and auto_continue
        token = current_pool_request.set(True)
        try:
            pooled = get_effective_prefs(db, 5)
            assert pooled.inject_enabled is False
            assert pooled.inject_text == ""
            assert pooled.retry_mode == "off"
            assert pooled.auto_continue_enabled is False
            # Group default redraw policy preserved
            assert pooled.first_token_redraw_enabled is True

            req = GeminiGenerateContentRequest(
                contents=[GeminiContent(role="user", parts=[GeminiPart(text="hello world")])]
            )
            prepared, _ = wrapper.prepare(req, "gemini-helium", stream=True, prefs=pooled)
            joined = " ".join(p.text or "" for c in prepared.contents for p in c.parts)
            assert secret_inject not in joined
            assert "hello world" in joined
        finally:
            current_pool_request.reset(token)

        # Explicit argument also overrides ContextVar safely
        assert get_effective_prefs(db, 5, pool_request=True).inject_enabled is False
        # ContextVar reset cleanly back to False
        assert current_pool_request.get() is False
        assert get_effective_prefs(db, 5).inject_enabled is True
    finally:
        db.close()


def test_bind_request_sets_and_resets_pool_flag(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("FAMILY_PROFILE", "production")
    monkeypatch.setenv("FAMILY_CAPACITY", "5")
    db_path = tmp_path / "bind.db"
    db = open_database(db_path)
    now_ns = time.time_ns()
    with db:
        db.execute("UPDATE slots SET paused=0 WHERE id=1")
        db.execute(
            "INSERT INTO bindings(slot, member, account, shared, started_ns) VALUES(1, 5, 'acc1', 0, ?)",
            (now_ns,),
        )
    db.close()

    from aistudio_api.family.bindings import Bindings

    key = "synthetic-channel-secret-bind"
    bindings = Bindings(db_path)
    fake_route = Route(
        binding=SimpleNamespace(version=1, slot=1, member=5, account="acc1", shared=False),
        client=SimpleNamespace(),
        ctx=SimpleNamespace(),
    )

    async def fake_route_fn(_binding):
        return fake_route

    family = SimpleNamespace(key=key, bindings=bindings, route=fake_route_fn)

    async def run_case(extra_headers: list[tuple[str, str]]) -> tuple[bool, bool]:
        hdrs = [
            ("x-goog-api-key", key),
            (HEADER.lower(), "5"),
            *extra_headers,
        ]
        req = _fake_request(hdrs)
        req.app.state.family = family
        gen = bind_request(req)
        await gen.__anext__()
        seen_ctx = current_pool_request.get()
        seen_route = bool(current_route.get().pool_request)
        try:
            await gen.__anext__()
        except StopAsyncIteration:
            pass
        assert current_pool_request.get() is False
        assert current_route.get() is None
        return seen_ctx, seen_route

    try:
        # 1) Signed pool request -> both ContextVar and Route.pool_request True
        sig = sign_pool_bypass(key, 5)
        assert asyncio.run(run_case([(POOL_HEADER.lower(), sig)])) == (True, True)
        # 2) Regular request with empty header fallback -> both False
        assert asyncio.run(run_case([(POOL_HEADER.lower(), "")])) == (False, False)
        # 3) Forged header -> both False
        assert asyncio.run(run_case([(POOL_HEADER.lower(), "v1.1700000000." + "0" * 64)])) == (False, False)
    finally:
        bindings.close()


def test_real_streaming_path_isolates_injection_and_auto_continue(monkeypatch, tmp_path) -> None:
    """Drive the real Gemini streaming builder to prove pool requests suppress inject & auto-continue."""
    from unittest.mock import AsyncMock, MagicMock

    from aistudio_api.api import dependencies
    from aistudio_api.application import api_service_gemini as gemini
    from aistudio_api.family.bindings import Bindings
    from aistudio_api.family.usage import Usage, current_usage
    from aistudio_api.infrastructure.gateway.client import PreparedRequest
    from aistudio_api.infrastructure.gateway.session import SessionContext
    from aistudio_api.infrastructure.gateway.wire_parser import parse_usage_metadata

    monkeypatch.setenv("FAMILY_PROFILE", "production")
    monkeypatch.setenv("FAMILY_CAPACITY", "5")

    db_path = tmp_path / "stream_iso.db"
    db = open_database(db_path)
    now_ns = time.time_ns()
    secret_inject = "CONTRIBUTOR_PRIVATE_INJECT_STREAM_99"
    with db:
        db.execute("UPDATE slots SET paused=0 WHERE id=1")
        db.execute(
            "INSERT INTO bindings(slot, member, account, shared, started_ns) VALUES(1, 5, 'acc1', 0, ?)",
            (now_ns,),
        )
    set_group_prefs(
        db,
        retry_enabled=True,
        inject_enabled=True,
        first_token_redraw_enabled=True,
        auto_continue_enabled=True,
    )
    set_member_prefs(
        db,
        5,
        retry_mode="aggressive",
        inject_enabled=True,
        inject_position="user_tail",
        inject_text=secret_inject,
        inject_skip_non_stream=False,
        first_token_redraw_enabled=False,
        auto_continue_enabled=True,
    )
    db.close()

    partial_text = "这是一段用于测试流中断续写的合成内容。" * 10
    assert len(partial_text) >= 120
    fake_usage = parse_usage_metadata([100, 10, 150, 0, None, None, None, None, None, 40])

    async def run_stream(is_pool: bool) -> tuple[list[dict], str]:
        recorded_calls: list[dict] = []
        client = MagicMock()
        async def fake_prepare(**kwargs):
            recorded_calls.append(dict(kwargs))
            return PreparedRequest(
                url="http://127.0.0.1:1",
                headers={},
                body="[]",
                ctx=SessionContext(cookies={"SID": "fake"}),
            )

        client.prepare_request = fake_prepare

        async def fake_stream(**_kwargs):
            if len(recorded_calls) == 1:
                yield "body", partial_text
                yield "usage", fake_usage.copy()
                # Deliberately omit finish_reason to simulate upstream mid-stream truncation!
                return
            yield "body", "续写完成结尾。"
            yield "finish_reason", 1
            yield "usage", fake_usage.copy()
            yield "done", None

        client.stream_generate_content = fake_stream
        monkeypatch.setattr(gemini, "ensure_active_account", AsyncMock(return_value=None))
        monkeypatch.setattr(dependencies, "get_client", lambda: client)

        bindings = Bindings(db_path)
        fake_route = Route(
            binding=SimpleNamespace(version=1, slot=1, member=5, account="acc1", shared=False),
            client=client,
            ctx=SessionContext(cookies={"SID": "fake"}),
            pool_request=is_pool,
        )
        req = GeminiGenerateContentRequest(
            contents=[GeminiContent(role="user", parts=[GeminiPart(text="你好请写一段")])]
        )
        rt_tok = current_route.set(fake_route)
        pl_tok = current_pool_request.set(is_pool)
        usage = Usage(bindings.db, 1)
        us_tok = current_usage.set(usage)
        body_parts: list[str] = []
        try:
            resp = await gemini.handle_gemini_generate_content(
                req=req,
                model_path="gemini-helium",
                stream=True,
                client=client,
            )
            async for chunk in resp.body_iterator:
                text = chunk.decode("utf-8", errors="ignore") if isinstance(chunk, bytes) else str(chunk)
                body_parts.append(text)
        finally:
            current_usage.reset(us_tok)
            current_pool_request.reset(pl_tok)
            current_route.reset(rt_tok)
            usage.close()
            bindings.close()
        return recorded_calls, "".join(body_parts)

    # Normal member request: prompt injection applied AND mid-stream truncation triggers auto-continue (2 calls)
    normal_calls, normal_sse = asyncio.run(run_stream(False))
    assert len(normal_calls) == 2
    assert secret_inject in str(normal_calls[0])
    assert "续写完成结尾" in normal_sse

    # Shared-pool request: NO prompt injection AND NO auto-continue (strictly 1 call)
    pool_calls, pool_sse = asyncio.run(run_stream(True))
    assert len(pool_calls) == 1
    assert secret_inject not in str(pool_calls[0])
    assert "续写完成结尾" not in pool_sse
