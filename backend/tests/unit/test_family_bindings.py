"""Family routing, lifecycle and account isolation without real credentials."""

import asyncio
import json
import sqlite3
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse

from aistudio_api.api import routes_gemini
from aistudio_api.api.app import app
from aistudio_api.api.state import runtime_state
from aistudio_api.application.account_orchestrator import (
    ensure_active_account,
    try_switch_account,
)
from aistudio_api.family.bindings import Bindings, Unavailable
from aistudio_api.family.identity import channel_rules, member_id
from aistudio_api.family.sessions import Family, configured_family, current


def test_bindings(tmp_path):
    path = tmp_path / "family.db"
    b = Bindings(path)
    for i in range(1, 6):
        b.bind(i, i, "pro", shared=True)
        b.pause(i, False)
    assert b.members() == [1, 2, 3, 4, 5]
    with b.acquire(1) as old:
        b.pause(1)
        with pytest.raises(Unavailable), b.acquire(1):
            pass
        with pytest.raises(ValueError):
            b.bind(1, 1, "new")
    for member, acct in [(1, "pro"), (2, "ultra")]:
        with pytest.raises(ValueError):
            b.bind(1, member, acct)
    b.pause(1, False)
    with b.acquire(1) as persisted:
        assert persisted == old
    b.pause(1)
    b.bind(1, 1, "ultra")
    b.pause(1, False)
    b.pause(2)
    with pytest.raises(ValueError):
        b.bind(2, 2, "ultra", shared=True)
    b.unbind(2)
    b.close()
    b = Bindings(path)
    with b.acquire(1) as new:
        assert new.version > old.version and not new.shared and new.account == "ultra"
    assert b.db.execute(
        "SELECT count(*) FROM bindings WHERE ended_ns IS NOT NULL"
    ).fetchone() == (2,)
    with pytest.raises(Unavailable), b.acquire(2):
        pass
    with pytest.raises(ValueError):
        b.bind(11, 9, "invalid")
    b.close()


def test_upgrade_five_slots(tmp_path):
    path = tmp_path / "legacy.db"
    db = sqlite3.connect(path)
    db.executescript("""
        CREATE TABLE slots(id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 5), paused INTEGER);
        INSERT INTO slots VALUES(1,0),(2,1),(3,0),(4,0),(5,0);
        CREATE TABLE bindings(version INTEGER PRIMARY KEY,slot INTEGER REFERENCES slots(id),
            member INTEGER,account TEXT,shared INTEGER,started_ns INTEGER,ended_ns INTEGER);
        INSERT INTO bindings VALUES(7,1,1,'first',1,100,NULL);
    """)
    db.close()
    b = Bindings(path)
    assert b.db.execute("SELECT paused FROM slots WHERE id=2").fetchone() == (1,)
    for i in range(6, 11):
        b.bind(i, i, "second", shared=True)
        b.pause(i, False)
    b.close()
    b = Bindings(path)
    with b.acquire(1) as first, b.acquire(10) as second:
        assert (
            first.version == 7
            and first.account == "first"
            and second.account == "second"
        )
    assert b.db.execute("PRAGMA foreign_key_check").fetchall() == []
    assert b.db.execute("PRAGMA foreign_keys").fetchone() == (1,)
    b.close()


@pytest.mark.parametrize(
    "values", [[], ["1", "2"], ["1,2"], ["0"], ["unbound"], ["-3"], ["01"], ["9" * 20]]
)
def test_bad_identity(values):
    req = Request(
        {
            "type": "http",
            "headers": [
                (b"x-goog-api-key", b"lab"),
                *((b"x-family-member", v.encode()) for v in values),
            ],
        }
    )
    with pytest.raises(HTTPException) as e:
        member_id(req, "lab")
    assert e.value.status_code == 403


def test_rules_and_config(monkeypatch, tmp_path):
    rules = channel_rules([4, 7])
    assert rules[0] == {"mode": "delete", "path": "user_id"}
    assert rules[1]["value"] == "unbound"
    assert rules[-1]["conditions"][0]["value"] == 7
    assert len(channel_rules(list(range(1, 11)))) == 12
    for invalid in [[1, 1], [0], list(range(1, 12))]:
        with pytest.raises(ValueError):
            channel_rules(invalid)
    monkeypatch.delenv("AISTUDIO_FAMILY_CHANNEL_KEY", raising=False)
    monkeypatch.setenv("AISTUDIO_FAMILY_DB", str(tmp_path / "missing"))
    with pytest.raises(ValueError):
        configured_family(None)


@pytest.fixture
def family(tmp_path, monkeypatch):
    accounts = {}
    for aid in ("one", "two"):
        path = tmp_path / aid
        path.mkdir()
        (path / "auth.json").write_text(json.dumps({"cookies": {"SID": aid}}))
        (path / "meta.json").write_text(json.dumps({"cookie_id": aid}))
        accounts[aid] = SimpleNamespace(
            id=aid, enabled=True, cookie_id=aid, auth_user="0", tier="Free"
        )
    service = SimpleNamespace(
        get_account=accounts.get,
        get_account_auth_path=lambda a: tmp_path / a / "auth.json",
        is_cookie_generation_current=lambda a, c: accounts[a].cookie_id == c,
    )
    monkeypatch.setattr(runtime_state, "account_service", service)
    fam = Family(tmp_path / "family.db", "lab", service)
    for i in range(1, 6):
        fam.bindings.bind(i, i, "one" if i < 4 else "two", shared=True)
        fam.bindings.pause(i, False)
    monkeypatch.setattr(app.state, "family", fam, raising=False)
    monkeypatch.setattr(
        "aistudio_api.infrastructure.config.get_configured_api_keys",
        lambda: {"lab", "other"},
    )
    return fam


@pytest.mark.asyncio
async def test_isolated_stream_and_retries(family, monkeypatch):
    from aistudio_api.family.usage import current_usage

    async def generate(model, req, client, *, stream):
        route = current.get()
        usage = current_usage.get()
        assert usage.binding == route.binding.version
        assert client is route.client

        async def inner():
            await asyncio.sleep(0.01)
            assert current.get() is route
            assert current_usage.get() is usage
            assert await ensure_active_account(1) is route.ctx
            assert not await try_switch_account()
            assert family.bindings.active[route.binding.slot] > 0
            yield str(route.binding.member) + route.ctx.cookies["SID"]

        if stream:
            return StreamingResponse(inner())
        return {
            "candidates": [{"content": {"parts": [{"text": await anext(inner())}]}}]
        }

    monkeypatch.setattr(routes_gemini, "handle_gemini_generate_content", generate)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as c:

        async def call(i, stream, key="lab"):
            path = "streamGenerateContent" if stream else "generateContent"
            return await c.post(
                "/v1beta/models/gemini-3.8-flash:" + path,
                headers={"x-goog-api-key": key, "x-family-member": str(i)},
                json={"contents": [{"role": "user", "parts": [{"text": "ok"}]}]},
            )

        results = await asyncio.gather(*(call(i % 5 + 1, i % 2) for i in range(20)))
        for j, r in enumerate(results):
            i = j % 5 + 1
            assert (
                r.status_code == 200 and str(i) + ("one" if i < 4 else "two") in r.text
            )
        assert (await call(9, True)).status_code == 403
        assert (await call(1, False, "other")).status_code == 401
        family.bindings.pause(2)
        assert (await call(2, True)).status_code == 403
        family.service.get_account("one").enabled = False
        assert (await call(1, True)).status_code == 503
        assert (await call(5, True)).status_code == 200
    assert len(family.clients) == 2
    assert current.get() is None and not any(family.bindings.active.values())
    await family.close()


@pytest.mark.asyncio
async def test_pinned_tier_and_cooldown(family, monkeypatch):
    from aistudio_api.application import account_orchestrator

    stats = SimpleNamespace(
        session_expired=False,
        get_cooldown_remaining=lambda _: 22.5,
        cooldown_reason=lambda _: ("day", "request"),
    )
    monkeypatch.setattr(
        runtime_state,
        "rotator",
        SimpleNamespace(
            is_account_available=lambda aid, model: aid == "two",
            get_account_stats=lambda _: stats,
        ),
    )
    with family.bindings.acquire(1) as binding:
        route = await family.route(binding)
        token = current.set(route)
        try:
            with pytest.raises(HTTPException) as exc:
                await ensure_active_account(0)
            assert (
                exc.value.status_code == 429
                and exc.value.headers["Retry-After"] == "23"
            )
            assert "每日请求次数已用尽" in exc.value.detail
            assert "北京时间" in exc.value.detail and "未发送至上游" in exc.value.detail
            stats.session_expired = True
            with pytest.raises(HTTPException) as exc:
                await ensure_active_account(0)
            assert exc.value.status_code == 503
            assert "登录已失效" in exc.value.detail and "未发送至上游" in exc.value.detail
            monkeypatch.setattr(
                account_orchestrator,
                "_resolve_model_tier_constraints",
                lambda _: ("Ultra", ("Ultra",), {"ultra"}),
            )
            with pytest.raises(HTTPException) as exc:
                await ensure_active_account(1)
            assert exc.value.status_code == 403
            assert set(family.clients) == {"one"}
        finally:
            current.reset(token)
    await family.close()


@pytest.mark.asyncio
async def test_continuation_guard(family):
    with family.bindings.acquire(1) as a, family.bindings.acquire(5) as b:
        one = await family.route(a)
        two = await family.route(b)
        token = current.set(one)
        try:
            send = AsyncMock(return_value=(200, b"ok"))
            one.client.session._transport.send_request = send
            for _ in range(2):
                await one.client.session.send_request(body="[]", ctx=one.ctx)
            assert send.await_count == 2
            with pytest.raises(RuntimeError):
                await one.client.session.send_request(body="[]", ctx=two.ctx)
            family.service.get_account("one").cookie_id = "replacement"
            with pytest.raises(HTTPException):
                await anext(
                    one.client.session.send_streaming_request(body="[]", ctx=one.ctx)
                )
            assert send.await_count == 2
        finally:
            current.reset(token)
    await family.close()
