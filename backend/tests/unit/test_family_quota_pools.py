"""Synthetic quota pools, binding changes and historical dispatch accounting."""

import tomllib
from collections import Counter
from datetime import UTC, datetime

import pytest

from aistudio_api.family.bindings import Bindings
from aistudio_api.family.quota_pools import DEFAULT_CONFIG, QuotaPools
from aistudio_api.family.usage import Usage
from aistudio_api.family.usage_summary import usage_summary

FLASH = "gemini-3.8-flash"
ARGON = "gemini-4-argon"
CARBON = "gemini-4-carbon"
END = 9_000_000_000_000


def config():
    return tomllib.loads(DEFAULT_CONFIG.read_text(encoding="utf-8"))


def test_catalog():
    pools = QuotaPools.load()
    models = [
        FLASH,
        "gemini-4-neon",
        "gemini-4-hydrogen",
        "gemini-3.1-pro-preview",
        ARGON,
    ]
    for index, name in enumerate(models):
        pool = "gemini-3.1-pro" if index == 3 else name
        assert pools.resolve(name, 0) == pool
        for suffix in ("-high", "-low"):
            assert pools.resolve("models/" + name + suffix, 0) == pool
            if index < 3:
                assert pools.resolve("完整输出-" + name + suffix, 0) == pool
    assert pools.resolve("gemini-flash-latest", 0) == FLASH
    assert pools.resolve("gemini-3.7-flash", 0) == FLASH
    assert pools.resolve("gemini-3.5-flash", 0) == "gemini-3.6-flash"
    for model in ("gemini-3.8-flash-tts", "new-high", "new-low", FLASH + "-low-high"):
        assert pools.resolve(model, 0) == model
    assert pools.resolve(ARGON, 10**18) != pools.resolve(CARBON, 10**18)


def test_reference_is_advisory():
    pools = QuotaPools.load()
    ref = pools.reference(FLASH, "Pro")
    assert (ref.requests, ref.tokens) == (100, 25_000_000)
    assert (ref.source, ref.enforcement) == ("community", "advisory")
    assert pools.reference(FLASH, "tier1") == ref
    assert pools.reference(FLASH, "Ultra_20X") == pools.reference(FLASH, "Ultra")
    assert pools.reference(FLASH, "Ultra").tokens == 30_000_000
    assert pools.reference(CARBON, "Pro") is None
    assert pools.reference(FLASH, "new-tier") is None
    assert pools.reference("unseen", "Ultra") is None


@pytest.mark.parametrize(
    "case", ["duplicate", "negative", "hard", "unknown", "naive", "overlap"]
)
def test_invalid_config(case):
    cfg = config()
    change = {
        "model": ARGON,
        "pool": CARBON,
        "effective_at": datetime(2030, 1, 1, tzinfo=UTC),
    }
    cfg["changes"] = [change]
    if case == "duplicate":
        cfg["pools"][CARBON]["aliases"] = [ARGON]
    if case == "negative":
        cfg["pools"][FLASH]["Pro"]["requests"] = -1
    if case == "hard":
        cfg["enforcement"] = "hard"
    if case == "unknown":
        change["pool"] = "missing"
    if case == "naive":
        change["effective_at"] = datetime(2030, 1, 1)
    if case == "overlap":
        cfg["changes"].append(change)
    with pytest.raises(ValueError):
        QuotaPools(cfg)


@pytest.fixture
def ledger(tmp_path):
    b = Bindings(tmp_path / "family.db")
    try:
        for i in range(1, 6):
            b.bind(i, i, "shared", shared=True)
            b.pause(i, False)
        yield b
    finally:
        b.close()


def start(b, member, model):
    with b.acquire(member) as binding:
        record = Usage(b.db, binding.version)
    record.start(model, True, False)
    return record


def dispatch(record, size, number=1):
    record.round = number
    record.dispatch()
    record.counts = {
        "prompt_tokens": size,
        "completion_tokens": 5,
        "cached_tokens": 1,
        "completion_tokens_details": {"reasoning_tokens": 2},
    }
    record.finish("reported")


def test_five_members_and_rebinding(ledger):
    b = ledger
    pools = QuotaPools.load()
    for member in range(1, 6):
        record = start(b, member, FLASH if member % 2 else "gemini-3.7-flash")
        dispatch(record, member)
        record.close()
    for member in range(1, 6):
        b.pause(member)
        b.bind(member, member, f"ultra{member}")
        b.pause(member, False)
        record = start(b, member, FLASH)
        dispatch(record, member * 10)
        record.close()
    shared = pools.usage(b.db, 0, END, account="shared")
    assert shared["shared", FLASH]["total_tokens"] == 40
    for member in range(1, 6):
        account = f"ultra{member}"
        own = pools.usage(b.db, 0, END, member=member)
        assert len(own) == 2 and own["shared", FLASH]["total_tokens"] == member + 5
        assert own[account, FLASH]["total_tokens"] == member * 10 + 5
        assert pools.usage(b.db, 0, END, account=account) == {
            (account, FLASH): own[account, FLASH]
        }
    b.pause(1)
    b.bind(1, 6, "ultra1")
    assert not pools.usage(b.db, 0, END, member=6)
    assert (
        pools.usage(b.db, 0, END, account="ultra1")["ultra1", FLASH]["total_tokens"]
        == 15
    )


def test_redirect_across_rounds(ledger):
    cfg = config()
    cfg["changes"] = [
        {
            "model": ARGON,
            "pool": CARBON,
            "effective_at": datetime.fromisoformat("1970-01-01T08:00:00.002+08:00"),
        }
    ]
    pools = QuotaPools(cfg)
    assert pools.resolve(ARGON + "-high", 1_999_999) == ARGON
    assert pools.resolve(ARGON + "-high", 2_000_000) == CARBON
    rec = start(ledger, 1, ARGON)
    dispatch(rec, 100)
    dispatch(rec, 200, 2)
    rec.close()
    with ledger.db as db:
        db.execute("update requests set started_ns=1000000")
        db.execute("update attempts set started_ns=seq*1000000")
    before = pools.usage(db, 1, 2, member=1)
    after = pools.usage(db, 2, 3, member=1)
    assert before["shared", ARGON]["total_tokens"] == 105
    assert after["shared", CARBON]["total_tokens"] == 205
    assert after["shared", CARBON]["continuations"] == 1
    assert after["shared", CARBON]["requests"] == 0


def test_reconcile(ledger, tmp_path):
    pools = QuotaPools.load()
    start(ledger, 1, "unknown").close()
    r = start(ledger, 1, FLASH)
    dispatch(r, 60)
    r.dispatch()
    r.counts = {"prompt_tokens": 800}
    r.dispatch()
    ledger.db.execute("PRAGMA query_only=ON")
    rows = pools.usage(ledger.db, 0, END, member=1)
    assert rows["shared", "unknown"]["not_sent"] == 1
    total = sum(rows.values(), Counter())
    expected = usage_summary(tmp_path / "family.db", 1, 0, END)["totals"]
    for k in (
        "requests",
        "attempts",
        "reported",
        "unknown",
        "pending",
        "not_sent",
        "retries",
        "total_tokens",
    ):
        assert total[k] == expected[k]
    assert total["total_tokens"] == 65
    for scope in ({}, {"member": 1, "account": "shared"}):
        with pytest.raises(ValueError):
            pools.usage(ledger.db, 0, END, **scope)


def test_estimated_unknown_queue_filtering_and_legacy_db(ledger, tmp_path):
    """Item 1 (口径一): queue-like zero-receipt attempts counted, fast errors / daily / partial excluded."""
    pools = QuotaPools.load()
    b = ledger
    now_ns = 100_000_000_000  # 100s in ns

    def add_attempt(outcome, wait_s, est, *, state="unknown", inp=None, out=None):
        r = start(b, 1, FLASH)
        r.round = 1
        r.dispatch()
        if inp is not None:
            r.counts["prompt_tokens"] = inp
        if out is not None:
            r.counts["completion_tokens"] = out
        r.outcome = outcome
        r.finish(state)
        r.close()
        with b.db:
            b.db.execute(
                "UPDATE attempts SET started_ns=?, ended_ns=? WHERE request_id=? AND seq=?",
                (now_ns, now_ns + int(wait_s * 1_000_000_000), r.id, r.seq),
            )
            if est is not None:
                b.db.execute(
                    "INSERT OR REPLACE INTO attempt_estimates VALUES(?,?,?)",
                    (r.id, r.seq, est),
                )

    # Included (口径一)
    add_attempt("overloaded", 2.0, 1000)       # 503 even <10s
    add_attempt("timeout", 1.0, 2000)          # timeout
    add_attempt("stream_interrupted", 1.0, 3000)
    add_attempt("interrupted", 1.0, 4000)
    add_attempt("error", 10.0, 5000)           # error >=10s
    # Excluded
    add_attempt("error", 9.0, 9999)            # fast error <10s (400 noise)
    add_attempt("daily_request", 30.0, 9999)   # daily limit excluded even >=10s
    add_attempt("daily_token", 30.0, 9999)
    add_attempt("rate_limited", 30.0, 9999)
    add_attempt("overloaded", 20.0, 9999, inp=50)  # partial receipt excluded
    add_attempt("terminal", 20.0, 9999, state="reported", inp=50, out=5)

    rows = pools.usage(b.db, 0, END, member=1)
    counts = rows["shared", FLASH]
    assert counts["estimated_unknown"] == 5
    assert counts["estimated_unknown_tokens"] == 15000
    summary = usage_summary(tmp_path / "family.db", 1, 0, END)["totals"]
    assert summary["estimated_unknown"] == 5
    assert summary["estimated_unknown_tokens"] == 15000

    # Legacy DB without attempt_estimates table must return 0 cleanly
    with b.db:
        b.db.execute("DROP TABLE attempt_estimates")
    legacy_counts = pools.usage(b.db, 0, END, member=1)["shared", FLASH]
    assert legacy_counts["estimated_unknown"] == 0
    assert legacy_counts["estimated_unknown_tokens"] == 0
    legacy_summary = usage_summary(tmp_path / "family.db", 1, 0, END)["totals"]
    assert legacy_summary["estimated_unknown"] == 0
    assert legacy_summary["estimated_unknown_tokens"] == 0
