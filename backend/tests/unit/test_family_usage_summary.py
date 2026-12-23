"""Member-scoped reporting on synthetic ledgers."""

from types import SimpleNamespace

import httpx
import pytest

from aistudio_api.api.app import app
from aistudio_api.api.state import runtime_state
from aistudio_api.family.bindings import Bindings
from aistudio_api.family.usage import Usage
from aistudio_api.family.usage_summary import usage_summary

URL = "/api/family/me/usage"
HEADERS = {"x-goog-api-key": "internal", "x-family-member": "1"}


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    path = tmp_path / "family.db"
    bindings = Bindings(path)
    for i in range(1, 6):
        bindings.bind(i, i, "private-pro", shared=True)
        bindings.pause(i, False)
    family = SimpleNamespace(key="internal", bindings=bindings)
    monkeypatch.setattr(app.state, "family", family, raising=False)
    try:
        yield bindings, path
    finally:
        bindings.close()


def start(bindings, member=1, model="neon"):
    with bindings.acquire(member) as binding:
        rec = Usage(bindings.db, binding.version)
    rec.start(model, True, True)
    return rec


def record(rec, size, number=1):
    rec.round = number
    rec.dispatch()
    rec.counts = {
        "prompt_tokens": size,
        "completion_tokens": 5,
        "cached_tokens": 1,
        "completion_tokens_details": {"reasoning_tokens": 2},
    }
    rec.finish("reported")


def test_windows_and_continuations(ledger):
    bindings, path = ledger
    rec = start(bindings)
    record(rec, 100)
    record(rec, 200, 2)
    record(rec, 300)
    rec.close()
    with bindings.db as db:
        db.execute("UPDATE requests SET started_ns=1000000")
        db.execute("UPDATE attempts SET started_ns=seq*1000000")
    first = usage_summary(path, 1, 1, 2)["totals"]
    second = usage_summary(path, 1, 2, 4)["totals"]
    assert first["requests"] == first["attempts"] == 1
    assert second["requests"] == 0 and second["attempts"] == 2
    assert second["retries"] == second["continuations"] == 1
    assert first["total_tokens"] + second["total_tokens"] == 615
    assert second["cached_tokens"] == 2 and second["thinking_tokens"] == 4
    assert second["tokens_complete"]


def test_states(ledger):
    bindings, path = ledger
    start(bindings).close()
    rec = start(bindings)
    rec.round = 1
    rec.dispatch()
    rec.counts = {"prompt_tokens": 100}
    rec.dispatch()
    totals = usage_summary(path, 1, 0, 9_000_000_000_000)["totals"]
    assert totals["not_sent"] == totals["open_requests"] == 1
    assert totals["unknown"] == totals["pending"] == 1
    assert totals["total_tokens"] == totals["reported"] == 0
    assert not totals["tokens_complete"]
    rec.close()


@pytest.mark.asyncio
async def test_shared_and_rebinding(ledger):
    bindings, _ = ledger
    for member in range(1, 6):
        rec = start(bindings, member)
        record(rec, member)
        rec.close()
    bindings.pause(1)
    bindings.bind(1, 1, "private-ultra")
    bindings.pause(1, False)
    for model in ("neon", "flash"):
        rec = start(bindings, model=model)
        record(rec, 10)
        rec.close()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as c:
        for member in range(1, 6):
            headers = {**HEADERS, "x-family-member": str(member)}
            r = await c.get(URL, headers=headers)
            assert r.status_code == 200 and "no-store" in r.headers["cache-control"]
            assert "private-" not in r.text and "request_id" not in r.text
            data = r.json()
            assert data["shared"] == (member != 1)
            if member == 1:
                assert [m["total_tokens"] for m in data["models"]] == [15, 21]
                assert len(data["by_binding"]) == 3
                assert data["totals"]["total_tokens"] == 36
            else:
                assert data["totals"]["total_tokens"] == member + 5
                assert len(data["by_binding"]) == 1
        bindings.pause(1)
        bindings.bind(1, 6, "private-ultra")
        bindings.pause(1, False)
        r = await c.get(URL, headers={**HEADERS, "x-family-member": "6"})
        assert not r.json()["models"] and r.json()["totals"]["attempts"] == 0
        assert (await c.get(URL, headers=HEADERS)).status_code == 403


@pytest.mark.asyncio
async def test_current_quota_independent_of_history(ledger, monkeypatch):
    bindings, _ = ledger
    service = SimpleNamespace(
        get_account=lambda aid: SimpleNamespace(tier="Pro", enabled=True, id=aid),
        get_account_auth_path=lambda aid: None,
    )
    monkeypatch.setattr(runtime_state, "account_service", service)
    for i in (1, 2):
        rec = start(bindings, i, "gemini-4-neon")
        record(rec, 50 * i)
        rec.close()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as c:
        r = await c.get(URL + "?end_ms=1", headers=HEADERS)
        assert r.status_code == 200 and "private-pro" not in r.text
        assert r.json()["health"] == {"state": "missing"}
        assert r.json()["totals"]["attempts"] == 0
        pools = r.json()["quota"]["pools"]
        assert set(pools) == {
            "gemini-helium", "gemini-4-carbon", "gemini-4-neon",
            "gemini-4-hydrogen", "gemini-3.8-flash",
        }
        assert pools["gemini-helium"]["reference"] is None
        assert pools["gemini-helium"]["estimated_remaining"] is None
        assert pools["gemini-4-neon"]["personal"]["total_tokens"] == 55
        assert pools["gemini-4-neon"]["estimated_remaining"]["requests"] == 48


@pytest.mark.asyncio
async def test_internal_only(ledger):
    bindings, _ = ledger
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as c:
        assert (await c.get(URL)).status_code == 401
        assert (await c.get(URL, headers={"x-family-member": "1"})).status_code == 401
        duplicate = [*HEADERS.items(), ("x-family-member", "2")]
        assert (await c.get(URL, headers=duplicate)).status_code == 403
        for query in (
            "member=2",
            "start_ms=1&start_ms=2",
            "start_ms=4&end_ms=4",
            "start_ms=-1",
            "end_ms=9223372036855",
        ):
            assert (await c.get(URL + "?" + query, headers=HEADERS)).status_code == 400
        bindings.pause(1)
        assert (await c.get(URL, headers=HEADERS)).status_code == 403
        app.state.family = None
        assert (await c.get(URL, headers=HEADERS)).status_code == 404


@pytest.mark.asyncio
async def test_same_member_multiple_client_keys(ledger):
    bindings, _ = ledger
    rec = start(bindings)
    record(rec, 50)
    rec.close()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as c:
        for key in ("first", "second"):
            headers = {**HEADERS, "authorization": "Bearer " + key}
            r = await c.get(URL, headers=headers)
            assert r.json()["totals"]["total_tokens"] == 55
            assert (await c.get(URL, headers={"authorization": key})).status_code == 401


@pytest.mark.asyncio
async def test_remote_denied(ledger):
    remote = httpx.ASGITransport(app=app, client=("192.0.2.1", 1234))
    async with httpx.AsyncClient(transport=remote, base_url="http://test") as c:
        assert (await c.get(URL, headers=HEADERS)).status_code == 404
