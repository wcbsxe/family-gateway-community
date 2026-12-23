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
