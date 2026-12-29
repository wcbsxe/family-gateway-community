import importlib.util
import json
import sqlite3
import sys
import time
from pathlib import Path


def _load_module():
    here = Path(__file__).resolve()
    for idx in (2, 3, 4):
        if idx < len(here.parents):
            candidate = here.parents[idx] / "tools" / "rollout_gate.py"
            if candidate.exists():
                path = candidate
                break
    else:
        path = here.parents[3] / "tools" / "rollout_gate.py"
    spec = importlib.util.spec_from_file_location("rollout_gate", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _make_family_db(db_path: Path, open_rows=(), open_attempts=0) -> Path:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "CREATE TABLE requests (id TEXT PRIMARY KEY, model TEXT, streaming INTEGER, started_ns INTEGER, ended_ns INTEGER, state TEXT, binding INTEGER)"
        )
        conn.execute(
            "CREATE TABLE attempts (request_id TEXT, seq INTEGER, ended_ns INTEGER, state TEXT)"
        )
        for idx, (model, streaming, started_ns, state) in enumerate(open_rows):
            conn.execute(
                "INSERT INTO requests (id, model, streaming, started_ns, ended_ns, state, binding) VALUES (?, ?, ?, ?, NULL, ?, 1)",
                (f"req_{idx}", model, streaming, started_ns, state),
            )
        # Also include a closed request with a sensitive-looking id to ensure it's never queried/printed
        conn.execute(
            "INSERT INTO requests (id, model, streaming, started_ns, ended_ns, state, binding) VALUES (?, ?, 1, 1000, 2000, 'closed', 1)",
            ("secret-token-like-id", "gemini-4-neon"),
        )
        for idx in range(open_attempts):
            conn.execute(
                "INSERT INTO attempts (request_id, seq, ended_ns, state) VALUES (?, 1, NULL, 'pending')",
                (f"req_{idx}",),
            )
        conn.commit()
    finally:
        conn.close()
    return db_path


class FakeClock:
    def __init__(self, start: float = 0.0):
        self.t = start

    def now(self) -> float:
        return self.t

    def sleep(self, sec: float) -> None:
        self.t += max(0.0, float(sec))


def test_build_payload_finish_vs_abort_and_sanitize():
    rg = _load_module()
    active = rg.build_maintenance_payload(
        True, phase="bad_phase", message="line1\nline2\r\n" + "x" * 250, now_ms=1000
    )
    assert active["active"] is True
    assert active["phase"] == "draining"
    assert "\n" not in active["message"] and "\r" not in active["message"]
    assert len(active["message"]) == 200
    assert active["started_ms"] == 1000
    assert active["finished_ms"] == 0

    fin = rg.build_maintenance_payload(False, mark_finished=True, now_ms=2000)
    assert fin == {
        "active": False,
        "phase": "idle",
        "message": "",
        "started_ms": 0,
        "updated_ms": 2000,
        "finished_ms": 2000,
    }

    abt = rg.build_maintenance_payload(False, mark_finished=False, now_ms=3000)
    assert abt == {
        "active": False,
        "phase": "idle",
        "message": "",
        "started_ms": 0,
        "updated_ms": 3000,
        "finished_ms": 0,
    }


def test_write_maintenance_atomic_no_leftover_tmp(tmp_path):
    rg = _load_module()
    target = tmp_path / "nested" / "maintenance.json"
    payload = rg.build_maintenance_payload(True, message="hello", now_ms=12345)
    rg.write_maintenance_atomic(target, payload, owner="")
    assert target.is_file()
    assert json.loads(target.read_text(encoding="utf-8")) == payload
    tmp_leftovers = [p.name for p in target.parent.iterdir() if ".tmp-" in p.name]
    assert tmp_leftovers == []


def test_discover_group_dbs_and_query_inflight_no_secrets(tmp_path):
    rg = _load_module()
    now_s = time.time()
    _make_family_db(tmp_path / "family-gateway-03" / "family.db", [("gemini-4-carbon", 1, int((now_s - 20) * 1e9), "open")], 1)
    _make_family_db(tmp_path / "family-gateway" / "family.db", [("gemini-4-neon", 1, int((now_s - 120) * 1e9), "open")], 1)
    _make_family_db(tmp_path / "family-gateway-02" / "family.db", [], 0)
    _make_family_db(tmp_path / "family-gateway-10" / "family.db", [], 0)

    dbs = rg.discover_group_dbs(base_dir=tmp_path)
    assert [name for name, _ in dbs] == ["family01", "family02", "family03", "family10"]

    snap = rg.collect_inflight_snapshot(
        dbs,
        "http://127.0.0.1:3000/family/api/status",
        now_s=now_s,
        relay_fetcher=lambda _url: {"ok": True, "http": 200, "body": {"active": False, "phase": "idle"}, "error": ""},
    )
    assert snap["total_open_req"] == 2
    assert snap["total_open_att"] == 2
    assert len(snap["long_requests"]) == 2
    assert {r["group"] for r in snap["long_requests"]} == {"family01", "family03"}
    serialized = json.dumps(snap)
    assert "secret-token-like-id" not in serialized
    assert "email" not in serialized


def test_drain_blocks_before_opening_gate_on_long_request(tmp_path):
    rg = _load_module()
    now_s = time.time()
    db1 = _make_family_db(tmp_path / "fg1.db", [("gemini-4-carbon", 1, int((now_s - 10) * 1e9), "open")], 1)
    maint = tmp_path / "maintenance.json"

    rc, res = rg._execute_drain(
        maint_path=maint,
        owner="",
        dbs=[("family01", db1)],
        relay_url="http://127.0.0.1:3000/family/api/status",
        message="test",
        passive_wait_sec=0,
        passive_all_zero=False,
        allow_long_inflight=False,
        long_models=("gemini-4-carbon",),
        long_age_sec=60,
        drain_timeout_sec=960,
        poll_interval=2.0,
        double_check_delay=1.0,
        on_timeout="abort",
        as_json=True,
        relay_fetcher=lambda _u: {"ok": True, "http": 200, "body": {"active": False, "phase": "idle"}, "error": ""},
    )
    assert rc == rg.EXIT_PREFLIGHT_BLOCKED
    assert res["gate_opened"] is False
    assert not maint.exists()


def test_passive_wait_and_double_check_drain(tmp_path):
    rg = _load_module()
    maint = tmp_path / "maintenance.json"
    clock = FakeClock()
    now_s = time.time()
    db1 = _make_family_db(tmp_path / "fg1.db", [], 0)

    # Sequence of db_querier responses:
    # passive #1: long carbon active
    # passive #2: cleared -> gate opens
    # drain #1: 1 short request
    # drain #2: 0 (first check passes)
    # drain #3: 1 (second check fails, must NOT release!)
    # drain #4: 0 (first check passes)
    # drain #5: 0 (second check passes -> released!)
    seq = [
        {"open_req": 1, "open_att": 1, "items": [{"model": "gemini-4-carbon", "streaming": 1, "age_s": 5, "state": "open"}]},
        {"open_req": 0, "open_att": 0, "items": []},
        {"open_req": 1, "open_att": 1, "items": [{"model": "gemini-4-neon", "streaming": 1, "age_s": 2, "state": "open"}]},
        {"open_req": 0, "open_att": 0, "items": []},
        {"open_req": 1, "open_att": 1, "items": [{"model": "gemini-4-neon", "streaming": 1, "age_s": 1, "state": "open"}]},
        {"open_req": 0, "open_att": 0, "items": []},
        {"open_req": 0, "open_att": 0, "items": []},
    ]
    calls = {"i": 0}

    def fake_db(_path, now_s=None):
        idx = min(calls["i"], len(seq) - 1)
        calls["i"] += 1
        return seq[idx]

    def fake_relay(_url):
        if maint.exists():
            data = json.loads(maint.read_text(encoding="utf-8"))
            if data.get("active"):
                return {"ok": True, "http": 200, "body": {"active": True, "phase": "updating"}, "error": ""}
        return {"ok": True, "http": 200, "body": {"active": False, "phase": "idle"}, "error": ""}

    rc, res = rg._execute_drain(
        maint_path=maint,
        owner="",
        dbs=[("family01", db1)],
        relay_url="http://127.0.0.1:3000/family/api/status",
        message="upgrade",
        passive_wait_sec=30,
        passive_all_zero=False,
        allow_long_inflight=False,
        long_models=("gemini-4-carbon",),
        long_age_sec=60,
        drain_timeout_sec=960,
        poll_interval=2.0,
        double_check_delay=1.0,
        on_timeout="abort",
        as_json=True,
        relay_fetcher=fake_relay,
        db_querier=fake_db,
        sleep_fn=clock.sleep,
        mono_fn=clock.now,
        now_ms_fn=lambda: 5000,
    )
    assert rc == rg.EXIT_OK
    assert res["gate_kept_open"] is True
    assert calls["i"] == 7
    assert json.loads(maint.read_text(encoding="utf-8"))["active"] is True


def test_default_timeout_960_and_unlimited_mode():
    rg = _load_module()
    assert rg.DEFAULT_DRAIN_TIMEOUT_SEC == 960

    clock = FakeClock()
    state = {"n": 0}

    def snap_fn():
        state["n"] += 1
        # Keep busy past 1000s (both 300s and 960s) before draining
        if clock.t < 1050:
            return {"fully_drained": False, "groups": {}, "long_requests": [], "relay_phase": "draining"}
        return {"fully_drained": True, "groups": {}, "long_requests": [], "relay_phase": "updating"}

    ok, _ = rg.drain_until_idle(
        snap_fn,
        drain_timeout_sec=0,
        poll_interval=50.0,
        double_check_delay=1.0,
        sleep_fn=clock.sleep,
        mono_fn=clock.now,
    )
    assert ok is True
    assert clock.t >= 1051


def test_drain_timeout_abort_vs_keep(tmp_path):
    rg = _load_module()
    maint = tmp_path / "maintenance.json"
    db1 = _make_family_db(tmp_path / "fg1.db", [("gemini-4-carbon", 1, int(time.time() * 1e9), "open")], 1)
    clock = FakeClock()

    rc_abort, res_abort = rg._execute_drain(
        maint_path=maint,
        owner="",
        dbs=[("family01", db1)],
        relay_url="http://127.0.0.1:3000/family/api/status",
        message="test",
        passive_wait_sec=0,
        passive_all_zero=False,
        allow_long_inflight=True,
        long_models=("gemini-4-carbon",),
        long_age_sec=60,
        drain_timeout_sec=10,
        poll_interval=5.0,
        double_check_delay=1.0,
        on_timeout="abort",
        as_json=True,
        relay_fetcher=lambda _u: {"ok": True, "http": 200, "body": {"active": True, "phase": "draining"}, "error": ""},
        sleep_fn=clock.sleep,
        mono_fn=clock.now,
        now_ms_fn=lambda: 9000,
    )
    assert rc_abort == rg.EXIT_DRAIN_TIMEOUT
    assert res_abort["gate_kept_open"] is False
    saved_abort = json.loads(maint.read_text(encoding="utf-8"))
    assert saved_abort["active"] is False and saved_abort["finished_ms"] == 0

    rc_keep, res_keep = rg._execute_drain(
        maint_path=maint,
        owner="",
        dbs=[("family01", db1)],
        relay_url="http://127.0.0.1:3000/family/api/status",
        message="test",
        passive_wait_sec=0,
        passive_all_zero=False,
        allow_long_inflight=True,
        long_models=("gemini-4-carbon",),
        long_age_sec=60,
        drain_timeout_sec=10,
        poll_interval=5.0,
        double_check_delay=1.0,
        on_timeout="keep",
        as_json=True,
        relay_fetcher=lambda _u: {"ok": True, "http": 200, "body": {"active": True, "phase": "draining"}, "error": ""},
        sleep_fn=clock.sleep,
        mono_fn=clock.now,
        now_ms_fn=lambda: 9500,
    )
    assert rc_keep == rg.EXIT_DRAIN_TIMEOUT
    assert res_keep["gate_kept_open"] is True
    assert json.loads(maint.read_text(encoding="utf-8"))["active"] is True


def test_run_sets_finished_ms_only_on_zero_exit(tmp_path, monkeypatch):
    rg = _load_module()
    maint = tmp_path / "maintenance.json"
    db1 = _make_family_db(tmp_path / "fg1.db", [], 0)
    monkeypatch.setattr(
        rg,
        "fetch_relay_status",
        lambda _u: {"ok": True, "http": 200, "body": {"active": True, "phase": "updating"}, "error": ""},
    )

    ok_cmd = f'"{sys.executable}" -c "raise SystemExit(0)"'
    rc_ok = rg.main([
        "run",
        "--maintenance-file", str(maint),
        "--owner", "",
        "--db", f"family01={db1}",
        "--drain-timeout", "5",
        "--poll-interval", "0.1",
        "--double-check-delay", "0",
        "--cmd", ok_cmd,
        "--json",
    ])
    assert rc_ok == rg.EXIT_OK
    saved_ok = json.loads(maint.read_text(encoding="utf-8"))
    assert saved_ok["active"] is False and saved_ok["finished_ms"] > 0

    fail_cmd = f'"{sys.executable}" -c "raise SystemExit(7)"'
    rc_fail = rg.main([
        "run",
        "--maintenance-file", str(maint),
        "--owner", "",
        "--db", f"family01={db1}",
        "--drain-timeout", "5",
        "--poll-interval", "0.1",
        "--double-check-delay", "0",
        "--cmd", fail_cmd,
        "--json",
    ])
    assert rc_fail == rg.EXIT_CMD_FAILED
    saved_fail = json.loads(maint.read_text(encoding="utf-8"))
    assert saved_fail["active"] is False and saved_fail["finished_ms"] == 0
