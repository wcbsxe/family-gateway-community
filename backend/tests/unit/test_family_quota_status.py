"""Current binding, shared limits, daily cooldown and reset boundaries."""

import time
from datetime import datetime

import pytest

from aistudio_api.family.bindings import Bindings
from aistudio_api.family.quota_pools import QuotaPools, Reference
from aistudio_api.family.quota_status import quota_status
from aistudio_api.family.quota_window import quota_window
from aistudio_api.family.usage import Usage

FLASH = "gemini-3.8-flash"
OLD = "gemini-3.7-flash"


def ms(stamp):
    return int(datetime.fromisoformat(stamp + "+00:00").timestamp() * 1000)


def test_boundary():
    t = ms("2026-12-17T08:00")
    assert quota_window(t - 1)["reset_ms"] == t
    assert quota_window(t)["start_ms"] == t


@pytest.mark.parametrize(("date", "hours"), [("2026-03-08", 23), ("2026-11-01", 25)])
def test_dst(date, hours):
    w = quota_window(ms(date + "T12:00"))
    if w["source"].startswith("fixed"):
        assert w["reset_ms"] - w["start_ms"] == 86400000
    else:
        assert w["reset_ms"] - w["start_ms"] == hours * 3600000


@pytest.fixture
def ledger(tmp_path):
    b = Bindings(tmp_path / "family.db")
    try:
        for i in (1, 2):
            b.bind(i, i, "private-id", shared=True)
            b.pause(i, False)
        yield b
    finally:
        b.close()


def read(b, stats=None, member=1, tier="Pro", pools=None):
    with b.db:
        b.db.execute("BEGIN")
        return quota_status(
            b.db,
            pools or QuotaPools.load(),
            member,
            [FLASH, OLD],
            time.time_ns() // 1000000,
            {"private-id": tier},
            {"private-id": stats or {}},
        )


def record(b, i, size):
    with b.acquire(i) as binding:
        u = Usage(b.db, binding.version)
        u.start(OLD, True, False)
        u.round = 1
        u.dispatch()
        if size:
            u.counts = {
                "prompt_tokens": size,
                "completion_tokens": 5,
                "cached_tokens": 4,
                "completion_tokens_details": {"reasoning_tokens": 2},
            }
            u.finish("reported")
        u.close()


def test_shared(ledger):
    record(ledger, 1, 10)
    record(ledger, 2, 30)
    record(ledger, 2, None)
    result = read(ledger)
    assert result["shared"] and "private-id" not in str(result)
    assert list(result["pools"]) == [FLASH]
    r = result["pools"][FLASH]
    assert r["personal"]["total_tokens"] == 15
    assert r["personal"]["unknown"] == 0 and r["incomplete"]
    assert r["estimated_remaining"] == {
        "requests": 97,
        "tokens": 25000000 - 50,
        "conservative_tokens": 25000000 - 50,
    }
    ledger.pause(1)
    ledger.bind(1, 1, "new")
    r = read(ledger)["pools"][FLASH]
    assert r["personal"]["attempts"] == 0 and r["estimated_remaining"] is None
    assert (
        read(ledger, member=2)["pools"][FLASH]["estimated_remaining"]["requests"] == 97
    )
    with pytest.raises(LookupError):
        read(ledger, member=3)


def test_partial_and_limit_snapshot(ledger):
    from aistudio_api.application.account_rotator import AccountStats
    from aistudio_api.domain.errors import QuotaErrorInfo
    from aistudio_api.family.usage import current_usage

    record(ledger, 2, 10)
    with ledger.acquire(1) as binding:
        u = Usage(ledger.db, binding.version)
        u.start(FLASH, True, True)
        u.round = 1
        u.dispatch()
        u.counts = {"prompt_tokens": 321448, "completion_tokens": 3730}
        u.observe(19, 0, 4399, 0, 0)
        u.outcome = "unrecognized_finish"
        u.finish("unknown")
        u.close()
        u = Usage(ledger.db, binding.version)
        u.start(FLASH, True, True)
        u.round = 1
        u.dispatch()
        token = current_usage.set(u)
        try:
            AccountStats("private-id").record_rate_limited(
                FLASH, quota_info=QuotaErrorInfo(unit="day", dimension="request", is_daily=True)
            )
        finally:
            current_usage.reset(token)
            u.close()
    assert ledger.db.execute(
        "SELECT output_kind,outcome FROM attempt_events WHERE finish_code=19"
    ).fetchone() == ("thinking_only", "unrecognized_finish")
    assert ledger.db.execute(
        "SELECT dimension,attempts,reported,confirmed,partial_tokens FROM daily_limits"
    ).fetchone() == ("request", 3, 1, 15, 325178)
    r = read(ledger)["pools"][FLASH]
    assert r["personal"]["partial"] == 1 and r["personal"]["total_tokens"] == 0
    assert r["personal"]["unknown"] == 2
    assert r["estimated_remaining"]["tokens"] == 25000000 - 15 - 325178
    assert read(ledger, member=2)["pools"][FLASH]["personal"]["partial_tokens"] == 0


@pytest.mark.parametrize(("requests", "tokens"), [(1, 100), (20, 10)])
def test_advisory(ledger, requests, tokens):
    pools = QuotaPools.load()
    pools.references[FLASH, "Pro"] = Reference(requests, tokens)
    record(ledger, 1, 20)
    r = read(ledger, pools=pools)["pools"][FLASH]
    assert 0 in r["estimated_remaining"].values()
    assert r["daily_cooldown"] is None


@pytest.mark.parametrize("dimension", ["token", "request"])
def test_cooldown(ledger, dimension):
    now = time.time()
    row = {
        "last_limit_unit": "day",
        "last_limit_dimension": dimension,
        "last_used": now,
        "cooldown_until": now + 300,
        "last_limit_retry_after": 300,
    }

    def cooldown(stats):
        return read(ledger, stats)["pools"][FLASH]["daily_cooldown"]

    assert cooldown({OLD: row}) == {
        "dimension": dimension,
        "source": "upstream_retry",
        "scope": "pool",
        "until_ms": round((now + 300) * 1000),
    }
    assert cooldown({"other": row}) is None
    assert cooldown({"general": row})["scope"] == "account"
    assert cooldown({OLD: dict(row, last_limit_unit="minute")}) is None
    assert cooldown({OLD: dict(row, cooldown_until=now - 10)}) is None
    assert (
        cooldown({OLD: dict(row, last_limit_retry_after=99)})["source"] == "scheduler"
    )


def test_late_success_preserves_daily_deadline(monkeypatch):
    from dataclasses import asdict

    from aistudio_api.application.account_rotator import AccountStats
    from aistudio_api.domain.errors import QuotaErrorInfo
    from aistudio_api.family.quota_status import _daily

    monkeypatch.setattr(AccountStats, "_quota_siblings", lambda *_: (FLASH, OLD))
    stats = AccountStats("synthetic")
    stats.record_rate_limited(
        FLASH, quota_info=QuotaErrorInfo(
            unit="day", dimension="request", is_daily=True, retry_after_seconds=3600
        )
    )
    entry = stats.get_model_daily(FLASH)
    deadline = entry.cooldown_until
    for model in (OLD, FLASH):
        stats.record_success(model, usage={"total_tokens": 50})
        assert not stats.is_available(FLASH)
        assert not stats.is_available(OLD)
    assert entry.cooldown_until == deadline and entry.total_tokens == 50
    restored = AccountStats.from_dict(stats.to_dict())
    assert not restored.is_available(FLASH)
    status = _daily(QuotaPools.load(), FLASH, {FLASH: asdict(entry)}, int(time.time()*1000))
    assert status["source"] == "upstream_retry"
    restored.clear_cooldown(FLASH)
    assert restored.is_available(OLD)
    entry.cooldown_until = time.time() - 1
    assert stats.is_available(FLASH)


def test_estimated_unknown_conservative_remaining_layered(ledger):
    """Item 1 (方案一): main remaining excludes estimates; conservative_tokens deducts them clamped at 0."""
    pools = QuotaPools.load()
    pools.references[FLASH, "Pro"] = Reference(100, 1000)
    record(ledger, 1, 200)  # total_tokens = 205
    with ledger.acquire(2) as binding:
        u = Usage(ledger.db, binding.version)
        u.start(FLASH, True, False)
        u.round = 1
        u.dispatch(est_input_tokens=600)
        u.outcome = "overloaded"
        u.finish("unknown")
        u.close()
    # Member 1 sees account-level estimated_unknown_tokens=600, personal=0
    r1 = read(ledger, member=1, pools=pools)["pools"][FLASH]
    assert r1["personal"]["estimated_unknown"] == 0
    assert r1["personal"]["estimated_unknown_tokens"] == 0
    assert r1["estimated_unknown"] == 1
    assert r1["estimated_unknown_tokens"] == 600
    assert r1["estimated_remaining"] == {
        "requests": 98,
        "tokens": 1000 - 205,
        "conservative_tokens": 1000 - 205 - 600,
    }
    # Clamp at 0 when estimates exceed remaining
    with ledger.acquire(2) as binding:
        u = Usage(ledger.db, binding.version)
        u.start(FLASH, True, False)
        u.round = 1
        u.dispatch(est_input_tokens=5000)
        u.outcome = "timeout"
        u.finish("unknown")
        u.close()
    r2 = read(ledger, member=2, pools=pools)["pools"][FLASH]
    assert r2["personal"]["estimated_unknown"] == 2
    assert r2["personal"]["estimated_unknown_tokens"] == 5600
    assert r2["estimated_remaining"]["tokens"] == 1000 - 205
    assert r2["estimated_remaining"]["conservative_tokens"] == 0
