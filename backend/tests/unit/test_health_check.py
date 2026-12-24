import importlib.util
from pathlib import Path


def _load_module():
    path = Path(__file__).resolve().parents[2] / "tools" / "health_check.py"
    if not path.exists():
        # Running inside .build/<name>/
        path = Path(__file__).resolve().parents[4] / "tools" / "health_check.py"
    spec = importlib.util.spec_from_file_location("health_check", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _healthy_report():
    return {
        "checked_at": "2026-12-23 16:00:00 CST",
        "hosts": {
            "gateway-demo": {
                "ok": True,
                "role": "prod",
                "load1": 0.1,
                "mem_avail_mb": 2800,
                "mem_total_mb": 3800,
                "disk_pct": 36,
                "wg_age_sec": 12,
                "services": {"gateway-backend": "active", "gateway-relay": "active"},
                "groups": {
                    "family01": {
                        "slots": 1,
                        "bound": 1,
                        "inflight_req": 0,
                        "inflight_att": 0,
                        "lines": [
                            {
                                "slot": 1,
                                "name": "A",
                                "paused": False,
                                "bound": True,
                                "state": "ok",
                                "tier": "Ultra",
                                "cooldowns": 0,
                            }
                        ],
                    }
                },
            },
            "egress-demo": {
                "ok": True,
                "role": "egress",
                "load1": 0.0,
                "mem_avail_mb": 420,
                "mem_total_mb": 700,
                "disk_pct": 14,
                "wg_age_sec": 15,
                "services": {"egress-demo-service": "active"},
            },
        },
        "public": [
            {
                "name": "main_family",
                "status": 200,
                "expected": 200,
                "severity": "critical",
                "latency_s": 0.5,
                "ok": True,
            },
        ],
    }


def test_evaluate_alerts_healthy():
    hc = _load_module()
    assert hc.evaluate_alerts(_healthy_report()) == []


def test_evaluate_alerts_detects_all_failure_modes():
    hc = _load_module()
    rep = _healthy_report()
    prod = rep["hosts"]["gateway-demo"]
    prod["disk_pct"] = 91
    prod["mem_avail_mb"] = 100
    prod["wg_age_sec"] = 300
    prod["services"]["gateway-relay"] = "failed"
    prod["groups"]["family01"]["lines"][0]["state"] = "expired"
    prod["groups"]["family01"]["lines"][0]["paused"] = True
    rep["hosts"]["proxy-demo"] = {"ok": False, "error": "timeout"}
    rep["public"][0]["ok"] = False
    rep["public"][0]["status"] = 502

    alerts = hc.evaluate_alerts(rep)
    keys = {a["key"] for a in alerts}
    assert "disk:gateway-demo" in keys
    assert "mem:gateway-demo" in keys
    assert "wg:gateway-demo" in keys
    assert "svc:gateway-demo:gateway-relay" in keys
    assert "acc:family01:1:expired" in keys
    assert "paused:family01:1" in keys
    assert "ssh:proxy-demo" in keys
    assert "url:main_family" in keys


def test_update_alert_state_dedup_and_recovery(tmp_path):
    hc = _load_module()
    state = tmp_path / "alert-state.json"
    alert_list = [
        {"severity": "critical", "key": "acc:family01:6:expired", "message": "expired"}
    ]

    ev1, a1 = hc.update_alert_state(state, alert_list)
    assert ev1 == "alert" and len(a1) == 1

    ev2, _ = hc.update_alert_state(state, alert_list)
    assert ev2 == "unchanged"

    ev3, a3 = hc.update_alert_state(state, [])
    assert ev3 == "recovered" and a3 == []

    ev4, _ = hc.update_alert_state(state, [])
    assert ev4 == "ok"


def test_explicit_targets_only(monkeypatch):
    import pytest

    hc = _load_module()
    monkeypatch.setattr(hc, "_run_ssh_json", lambda *_: pytest.fail("unexpected SSH"))
    monkeypatch.setattr(hc, "_probe_url", lambda *_: pytest.fail("unexpected HTTP"))
    for opts in (
        {},
        {"domain": "https://example.org"},
        {"extra_hosts": ["-invalid"]},
        {"dual": True, "domain": "example.org"},
        {"gateway": "demo", "wg": "bad value"},
        {"relay": "-invalid"},
        {"relay": "demo", "interface": "bad value"},
        {"relay": "demo", "gateway": "demo"},
        {"domain": "example.org", "interface": "eth0"},
    ):
        with pytest.raises(ValueError):
            hc.collect_report(**opts)


def test_configured_probes(monkeypatch):
    hc = _load_module()

    def host(alias, script):
        body = script.splitlines()[2:-1]
        compile(chr(10).join(body), "remote-test", "exec")
        if alias == "demo":
            assert "dual = True" in script and "iface = 'wg0'" in script
        return {"ok": True}

    monkeypatch.setattr(hc, "_run_ssh_json", host)
    monkeypatch.setattr(
        hc, "_probe_url", lambda name, url, expected, severity: (url, expected)
    )
    report = hc.collect_report(
        gateway="demo", dual=True, extra_hosts=["proxy"], domain="example.org", wg="wg0"
    )
    assert set(report["hosts"]) == {"demo", "proxy"}
    assert report["public"] == [
        ("https://example.org/family", 200),
        ("https://example.org/family/api/usage", 401),
    ]


def test_relay_probe_is_opt_in(monkeypatch):
    hc = _load_module()

    def fake_host(alias, script):
        compile(chr(10).join(script.splitlines()[2:-1]), "remote-test", "exec")
        assert ("if True:" in script) == (alias == "edge")
        assert "iface = 'eth0'" in script
        return {"ok": True}

    monkeypatch.setattr(hc, "_run_ssh_json", fake_host)
    report = hc.collect_report(extra_hosts=["other"], relay="edge", interface="eth0")
    assert set(report["hosts"]) == {"edge", "other"}


def test_monthly_traffic_warning():
    hc = _load_module()
    node = {"ok": True}
    report = {"hosts": {"edge": node}}
    for usage, expected in [
        (399.999, []),
        (400, ["bw:edge"]),
        (None, ["traffic:edge"]),
    ]:
        node["bw_month_gb"] = usage
        assert [a["key"] for a in hc.evaluate_alerts(report)] == expected
    node["bw_month_gb"] = 410
    assert hc.evaluate_alerts(report, bw_warn_gb=450) == []


def test_month_selection_and_units(monkeypatch):
    import json
    from types import SimpleNamespace

    import pytest

    hc = _load_module()
    current = {"date": {"year": 2026, "month": 12}, "rx": 400 * 10**9, "tx": 20 * 10**9}
    prior = {"date": {"year": 2026, "month": 11}, "rx": 5, "tx": 7}
    interfaces = [
        {"name": "wg0", "traffic": {"month": [prior]}},
        {"name": "eth0", "traffic": {"month": [current, prior]}},
    ]

    def fake_host(alias, script):
        # Exercise only the generated traffic block with synthetic command output.
        start = script.index("relay_probe = {}")
        stop = script.index("load1 =", start)
        scope = {
            "json": json,
            "time": SimpleNamespace(
                localtime=lambda: SimpleNamespace(tm_year=2026, tm_mon=12)
            ),
            "cmd_out": lambda cmd, *args: (
                json.dumps({"interfaces": interfaces}) if cmd == "vnstat" else ""
            ),
        }
        exec(script[start:stop], scope)
        return {"ok": True, **scope["relay_probe"]}

    monkeypatch.setattr(hc, "_run_ssh_json", fake_host)
    for iface in (None, "wg0", "missing"):
        report = hc.collect_report(relay="edge", interface=iface)
        assert hc.evaluate_alerts(report)[0]["key"] == "traffic:edge"
    report = hc.collect_report(
        relay="edge", interface="eth0", bw_unit="gb", bw_limit=500
    )
    node = report["hosts"]["edge"]
    assert node["bw_month"] == 420 and node["bw_unit"] == "GB"
    assert node["bw_month_gb"] == 420 * 10**9 / 1024**3
    assert hc.evaluate_alerts(report, bw_unit="gb", bw_warn=400)[0]["key"] == "bw:edge"
    assert hc.evaluate_alerts(report, bw_unit="gib", bw_warn=400) == []
    assert hc.evaluate_alerts(report, bw_unit="gb", bw_warn_gb=400) == []
    current.update(rx=0, tx=0)
    zero = hc.collect_report(relay="edge", interface="eth0")
    assert zero["hosts"]["edge"]["bw_month"] == 0
    assert hc.evaluate_alerts(zero) == []
    current.update(rx=-1)
    assert (
        hc.collect_report(relay="edge", interface="eth0")["hosts"]["edge"]["bw_month"]
        is None
    )
    for args in (
        ["--bw-warn", "0"],
        ["--bw-limit", "nan"],
        ["--bw-warn", "5", "--bw-warn-gb", "9"],
    ):
        with pytest.raises(SystemExit):
            hc.main(["--relay-host", "edge", *args])
