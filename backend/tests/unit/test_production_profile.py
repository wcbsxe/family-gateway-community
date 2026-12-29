import sqlite3
from types import SimpleNamespace

import pytest

from aistudio_api.family.admin import change, lines
from aistudio_api.family.bindings import Bindings, Unavailable
from aistudio_api.family.identity import channel_rules


def test_fresh_exclusive(tmp_path, monkeypatch):
    from aistudio_api.family.sessions import configured_family

    monkeypatch.setenv("FAMILY_PROFILE", "production")
    monkeypatch.delenv("AISTUDIO_FAMILY_DB", raising=False)
    monkeypatch.delenv("AISTUDIO_FAMILY_CHANNEL_KEY", raising=False)
    with pytest.raises(ValueError, match="database"):
        configured_family(None)
    path = tmp_path / "fresh.db"
    b = Bindings(path)
    assert b.capacity == 5 and not b.allow_shared
    assert b.db.execute("SELECT count(*),sum(paused) FROM slots").fetchone() == (5, 5)
    for table in ("bindings", "requests", "attempts", "daily_limits", "delivery_events"):
        assert b.db.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)
    for slot in range(1, 6):
        b.bind(slot, slot + 1, f"account{slot}")
        b.pause(slot, False)
    with pytest.raises(Unavailable), b.acquire(1):
        pass
    assert len(channel_rules(b.members())) == 7
    for ids in ([1], list(range(2, 8))):
        with pytest.raises(ValueError):
            channel_rules(ids)
    b.pause(1)
    for args in [(6, 7, "new"), (1, 1, "new"), (1, 2, "account2"), (1, 3, "new")]:
        with pytest.raises(ValueError):
            b.bind(*args)
    with pytest.raises(ValueError):
        b.bind(1, 2, "new", shared=True)
    assert lines(b)[0]["account"] == "account1"
    with pytest.raises(sqlite3.IntegrityError), b.db:
        b.db.execute("UPDATE bindings SET shared=1 WHERE slot=1")
    with pytest.raises(sqlite3.IntegrityError), b.db:
        b.db.execute("UPDATE bindings SET account='account2' WHERE slot=1")
    names = tmp_path / "names.json"
    names.write_text('{"2":"示例"}', encoding="utf8")
    monkeypatch.setenv("FAMILY_MEMBER_NAMES", str(names))
    assert lines(b)[0]["name"] == "示例"
    b.close()
    b = Bindings(path)
    assert b.members() == [2, 3, 4, 5, 6]
    b.close()
    monkeypatch.setenv("FAMILY_PROFILE", "testing")
    with pytest.raises(ValueError):
        Bindings(path)


@pytest.mark.asyncio
async def test_admin_cannot_share(tmp_path):
    b = Bindings(tmp_path / "app.db")
    b.bind(1, 2, "alpha")
    with pytest.raises(ValueError, match="独占"):
        await change(SimpleNamespace(bindings=b), 1, SimpleNamespace(shared=True))
    b.close()


def test_reject_test_database(tmp_path, monkeypatch):
    path = tmp_path / "lab.db"
    monkeypatch.setenv("FAMILY_PROFILE", "testing")
    b = Bindings(path)
    b.bind(1, 2, "shared", shared=True)
    b.bind(10, 3, "shared", shared=True)
    b.close()
    monkeypatch.delenv("FAMILY_PROFILE")
    with pytest.raises(ValueError):
        Bindings(path)
    monkeypatch.setenv("FAMILY_PROFILE", "typo")
    with pytest.raises(ValueError):
        Bindings(path)


@pytest.mark.parametrize("password", [None, "", "  ", "synthetic"])
def test_production_password(tmp_path, monkeypatch, password):
    from aistudio_api.config import settings
    from aistudio_api.family.sessions import configured_family

    db = tmp_path / "family.db"
    Bindings(db).close()
    monkeypatch.setenv("FAMILY_PROFILE", "production")
    monkeypatch.setenv("AISTUDIO_FAMILY_DB", str(db))
    monkeypatch.setenv("AISTUDIO_FAMILY_CHANNEL_KEY", "lab")
    monkeypatch.setattr(settings, "web_password", password)
    if not (password or "").strip():
        with pytest.raises(ValueError, match="AISTUDIO_WEB_PASSWORD"):
            configured_family(None)
    else:
        family = configured_family(None)
        family.bindings.close()


def test_production_capacity_six_exclusive_and_expand(tmp_path, monkeypatch):
    path = tmp_path / "expand6.db"
    monkeypatch.setenv("FAMILY_PROFILE", "production")
    monkeypatch.delenv("FAMILY_CAPACITY", raising=False)
    b = Bindings(path)
    assert b.capacity == 5 and not b.allow_shared
    for slot in range(1, 6):
        b.bind(slot, slot + 1, f"account{slot}")
        b.pause(slot, False)
    b.close()

    for bad in ("4", "9", "10", "abc", ""):
        monkeypatch.setenv("FAMILY_CAPACITY", bad)
        with pytest.raises(ValueError, match="FAMILY_CAPACITY"):
            Bindings(path)

    monkeypatch.setenv("FAMILY_CAPACITY", "6")
    b = Bindings(path)
    assert b.capacity == 6 and not b.allow_shared
    assert b.db.execute("SELECT id, paused FROM slots ORDER BY id").fetchall() == [
        (1, 0), (2, 0), (3, 0), (4, 0), (5, 0), (6, 1),
    ]
    assert b.members() == [2, 3, 4, 5, 6]
    with pytest.raises(ValueError):
        b.bind(6, 1, "account6")
    with pytest.raises(ValueError):
        b.bind(6, 7, "account1")
    with pytest.raises(ValueError):
        b.bind(6, 7, "account6", shared=True)
    b.bind(6, 12, "account6")
    assert len(channel_rules(b.members())) == 8
    with pytest.raises(ValueError):
        channel_rules([2, 3, 4, 5, 6, 7, 8])
    b.pause(6, False)
    with b.acquire(12) as binding:
        assert binding.slot == 6 and binding.account == "account6" and not binding.shared
    b.close()


def test_production_refuses_slot_capacity_downgrade(monkeypatch, tmp_path):
    from aistudio_api.family.bindings import Bindings

    monkeypatch.setenv("FAMILY_PROFILE", "production")
    monkeypatch.setenv("FAMILY_CAPACITY", "6")
    db_path = tmp_path / "family6.db"
    b6 = Bindings(db_path)
    b6.bind(6, 12, "account6")
    b6.close()

    monkeypatch.setenv("FAMILY_CAPACITY", "5")
    with pytest.raises(ValueError, match="capacity mismatch"):
        Bindings(db_path)

    monkeypatch.delenv("FAMILY_CAPACITY")
    with pytest.raises(ValueError, match="capacity mismatch"):
        Bindings(db_path)

    monkeypatch.setenv("FAMILY_CAPACITY", "6")
    reopened = Bindings(db_path)
    assert reopened.members() == [12]
    reopened.close()


def test_production_capacity_expand_six_to_seven_and_refuse_downgrade(tmp_path, monkeypatch):
    path = tmp_path / "expand7.db"
    monkeypatch.setenv("FAMILY_PROFILE", "production")
    monkeypatch.setenv("FAMILY_CAPACITY", "6")
    b = Bindings(path)
    for slot in range(1, 7):
        b.bind(slot, slot + 1, f"account{slot}")
        b.pause(slot, False)
    b.close()

    monkeypatch.setenv("FAMILY_CAPACITY", "7")
    b7 = Bindings(path)
    assert b7.capacity == 7 and not b7.allow_shared
    assert b7.db.execute("SELECT id, paused FROM slots ORDER BY id").fetchall() == [
        (1, 0), (2, 0), (3, 0), (4, 0), (5, 0), (6, 0), (7, 1),
    ]
    assert b7.members() == [2, 3, 4, 5, 6, 7]
    with pytest.raises(ValueError):
        b7.bind(7, 1, "account7")
    with pytest.raises(ValueError):
        b7.bind(7, 20, "account7", shared=True)
    b7.bind(7, 20, "account7")
    assert len(channel_rules(b7.members())) == 9
    with pytest.raises(ValueError):
        channel_rules([2, 3, 4, 5, 6, 7, 8, 9])
    b7.pause(7, False)
    with b7.acquire(20) as binding:
        assert binding.slot == 7 and binding.account == "account7" and not binding.shared
    b7.close()

    monkeypatch.setenv("FAMILY_CAPACITY", "6")
    with pytest.raises(ValueError, match="capacity mismatch"):
        Bindings(path)

    monkeypatch.setenv("FAMILY_CAPACITY", "8")
    b8 = Bindings(path)
    assert b8.capacity == 8
    assert b8.db.execute("SELECT id, paused FROM slots WHERE id=8").fetchone() == (8, 1)
    b8.close()

    monkeypatch.setenv("FAMILY_CAPACITY", "9")
    with pytest.raises(ValueError, match="FAMILY_CAPACITY"):
        Bindings(path)
