import asyncio
from types import SimpleNamespace

import httpx
import pytest

from aistudio_api.api.app import app
from aistudio_api.api.routes_family import _alias
from aistudio_api.api.routes_family_admin import Change
from aistudio_api.config import settings
from aistudio_api.family.admin import change, health, lines
from aistudio_api.family.bindings import Bindings, Unavailable
from aistudio_api.family.usage import Usage


@pytest.fixture
def family(tmp_path, monkeypatch):
    b = Bindings(tmp_path / "family.db")
    accounts = {}
    for aid in ("one", "two"):
        (tmp_path / aid).mkdir()
        (tmp_path / aid / "auth").touch()
        accounts[aid] = SimpleNamespace(id=aid, enabled=True, name=aid, tier="Pro")
    service = SimpleNamespace(
        get_account=accounts.get,
        list_accounts=accounts.values,
        get_account_auth_path=lambda aid: tmp_path / aid / "auth",
    )
    family = SimpleNamespace(bindings=b, service=service)
    for i in (1, 2):
        b.bind(i, i, "one", shared=True)
        b.pause(i, False)
    monkeypatch.setattr(app.state, "family", family, raising=False)
    monkeypatch.setattr(settings, "web_password", "local")
    yield family
    b.close()


def cmd(**kw):
    return Change(
        **({"version": 1, "paused": False, "action": "bind", "account": "two"} | kw)
    )


def test_health_requires_fresh_success_and_preserves_cooldowns(family):
    db = family.bindings.db
    account = family.service.get_account("one")
    account.last_used = "2020-01-01T00:00:00+00:00"
    stats = SimpleNamespace(
        session_expired=False,
        get_cooldown_remaining=lambda m: 60 if m == "gemini-4-neon" else 0,
    )
    assert health(db, None, stats, False)["state"] == "missing"
    assert health(db, account, None, True)["state"] == "unknown"
    assert health(db, account, stats, True)["state"] == "pending"
    rec = Usage(db, 1)
    rec.start("gemini-4-carbon", False, False)
    rec.route = ("native", "disabled", False, False, False, None)
    rec.round = 1
    rec.dispatch()
    rec.delivery = "valid_output"
    rec.close()
    state = health(db, account, stats, True)
    assert state["state"] == "ok"
    assert list(state["cooldowns"]) == ["gemini-4-neon"]
    account.last_used = "2099-01-01T00:00:00+00:00"
    assert health(db, account, stats, True)["state"] == "pending"
    stats.session_expired = True
    assert health(db, account, stats, True) == {"state": "expired"}
    account.enabled = False
    assert health(db, account, stats, False)["state"] == "disabled"


@pytest.mark.asyncio
async def test_drain(family):
    b = family.bindings
    with b.acquire(1):
        task = asyncio.create_task(change(family, 1, cmd()))
        await asyncio.sleep(0)
        with pytest.raises(Unavailable), b.acquire(1):
            pass
        with b.acquire(2) as second:
            assert second.account == "one"
        with pytest.raises(ValueError):
            await change(family, 1, cmd())
    await task
    assert lines(b)[0]["account"] == "two" and not b.draining
    with pytest.raises(ValueError):
        await change(family, 1, cmd(action="pause"))
    with pytest.raises(ValueError):
        await change(family, 2, cmd(version=2, shared=True))
    assert b.db.execute("select count(*) from bindings").fetchone() == (3,)


@pytest.mark.asyncio
async def test_timeout(family):
    b = family.bindings
    with b.acquire(1), pytest.raises(TimeoutError):
        await change(family, 1, cmd(), 0.01)
    with b.acquire(1) as original:
        assert original.account == "one"
    await change(family, 1, cmd(action="pause"))
    await change(family, 1, cmd(paused=True))
    assert lines(b)[0]["paused"]
    await change(family, 1, cmd(paused=True, version=3, action="resume"))
    with b.acquire(1) as current:
        assert current.account == "two"


@pytest.mark.asyncio
async def test_admin(family):
    url = "/api/family-admin"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as c:
        assert (await c.get(url)).status_code == 401
        c.headers["Authorization"] = "Bearer local"
        d = await c.get(url)
        assert d.status_code == 200 and len(d.json()["lines"]) == 2
        assert "no-store" in d.headers["cache-control"]
        assert (
            await c.post(url + "/1", json=cmd(account="missing").model_dump())
        ).status_code == 409
        assert (
            await c.post(
                url + "/1",
                json=cmd().model_dump(),
                headers={"sec-fetch-site": "cross-site"},
            )
        ).status_code == 403
        assert (await c.post(url + "/1", json=cmd().model_dump())).status_code == 200
        assert (await c.get(url)).json()["lines"][0]["account"] == "two"


@pytest.mark.asyncio
async def test_bridge(family, monkeypatch, tmp_path):
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(tmp_path))
    key = "local-test" * 5
    (tmp_path / "family-control").write_text(key)
    url = "/api/family/control"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        assert (
            await client.get(url, headers={"Authorization": "Bearer local"})
        ).status_code == 403
        assert (
            await client.post(url + "/1", json=cmd().model_dump())
        ).status_code == 403
        client.headers["x-family-control"] = key
        data = (await client.get(url)).json()
        assert "name" not in data["accounts"][0]
        assert data["lines"][0]["account"] == _alias(key.encode(), "one")
        assert (
            await client.post(url + "/1", json=cmd().model_dump())
        ).status_code == 409
        payload = cmd(account=_alias(key.encode(), "two")).model_dump()
        assert (await client.post(url + "/1", json=payload)).status_code == 200
        assert lines(family.bindings)[0]["account"] == "two"
