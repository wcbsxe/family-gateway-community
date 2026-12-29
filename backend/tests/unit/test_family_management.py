"""Unit tests for Family Gateway unified management backend modules & routes."""

from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from aistudio_api.api.app import app
from aistudio_api.api.routes_family import _alias
from aistudio_api.api.routes_family_admin import Change
from aistudio_api.api.state import runtime_state
from aistudio_api.config import settings
from aistudio_api.family.admin import change, lines
from aistudio_api.family.audit import query_audit, record_audit
from aistudio_api.family.bindings import Bindings
from aistudio_api.family.diagnostics import (
    binding_history,
    group_analytics,
    quota_pools_info,
    recent_requests,
)
from aistudio_api.family.manage import (
    execute_account_action,
    import_new_account,
    mask_email,
)
from aistudio_api.family.registry import (
    delete_link,
    delete_member_profile,
    delete_node,
    import_health_snapshot,
    import_registry_bundle,
    read_registry,
    save_layout,
    seed_default_topology,
    upsert_link,
    upsert_member_profile,
    upsert_node,
)
from aistudio_api.family.self_import import SelfImportError
from aistudio_api.family.usage import Usage

SYNTH_KEY = "test-bridge-key-" * 3


class FakeAccountService:
    def __init__(self, base_dir: Path):
        self.base_dir = base_dir
        self._accounts: dict[str, SimpleNamespace] = {}
        self._counter = 0

    def add_fake(
        self,
        aid: str,
        *,
        email: str = "",
        tier: str = "Pro",
        enabled: bool = True,
        auth_user: str = "0",
        notes: str = "",
        last_used: str = "2020-01-01T00:00:00+00:00",
    ) -> SimpleNamespace:
        d = self.base_dir / aid
        d.mkdir(parents=True, exist_ok=True)
        (d / "auth.json").write_text(
            json.dumps({"cookies": [{"name": "NID", "value": "synth"}]}),
            encoding="utf-8",
        )
        acc = SimpleNamespace(
            id=aid,
            name=aid,
            email=email,
            tier=tier,
            enabled=enabled,
            auth_user=auth_user,
            notes=notes,
            last_used=last_used,
            cookie_id=f"c_{aid}",
        )
        self._accounts[aid] = acc
        return acc

    def get_account(self, aid: str):
        return self._accounts.get(aid)

    def list_accounts(self):
        return list(self._accounts.values())

    def get_account_auth_path(self, aid: str) -> Path | None:
        if aid not in self._accounts:
            return None
        return self.base_dir / aid / "auth.json"

    def save_account_from_cookies(
        self,
        *,
        name: str,
        email: str | None,
        storage_state: dict,
        auth_user: str = "0",
        cookie_id: str | None = None,
        tier: str = "Free",
        enabled: bool = True,
        notes: str = "",
        **_kw,
    ):
        self._counter += 1
        aid = f"acc_imported_{self._counter}"
        acc = self.add_fake(
            aid,
            email=email or "",
            tier=tier,
            enabled=enabled,
            auth_user=auth_user,
            notes=notes,
        )
        acc.name = name
        acc.cookie_id = cookie_id or f"c_{aid}"
        return acc

    def toggle_account_enabled(self, aid: str, enabled: bool | None = None):
        acc = self._accounts.get(aid)
        if not acc:
            return None
        acc.enabled = (not acc.enabled) if enabled is None else bool(enabled)
        return acc

    def update_account_tier(self, aid: str, tier: str) -> bool:
        acc = self._accounts.get(aid)
        if not acc:
            return False
        acc.tier = tier
        return True

    def update_account_notes(self, aid: str, notes: str):
        acc = self._accounts.get(aid)
        if not acc:
            return None
        acc.notes = notes
        return acc

    def delete_account(self, aid: str) -> bool:
        return self._accounts.pop(aid, None) is not None

    async def rotate_account_cookies(self, aid: str, session=None):
        return {"ok": True, "status": 200, "updated": ["NID"]}


class FakeStats:
    def __init__(self, *, session_expired: bool = False, cooldown: float = 0.0):
        self.session_expired = session_expired
        self._cooldown = cooldown
        self.daily_models: dict = {}

    def get_cooldown_remaining(self, _model: str) -> float:
        return self._cooldown


class FakeRotator:
    def __init__(self):
        self.stats: dict[str, FakeStats] = {}
        self.removed: list[str] = []
        self.cleared: list[str] = []

    def add_account(self, aid: str) -> None:
        self.stats.setdefault(aid, FakeStats())

    def remove_account(self, aid: str) -> None:
        self.removed.append(aid)
        self.stats.pop(aid, None)

    def get_account_stats(self, aid: str):
        return self.stats.get(aid)

    def clear_cooldown(self, aid: str) -> None:
        self.cleared.append(aid)
        if aid in self.stats:
            self.stats[aid]._cooldown = 0.0

    def clear_session_expired(self, aid: str) -> None:
        if aid in self.stats:
            self.stats[aid].session_expired = False

    def clear_auth_errors(self, _aid: str) -> None:
        pass


def _make_family(tmp_path: Path, monkeypatch, *, profile: str = "testing"):
    monkeypatch.setenv("FAMILY_PROFILE", profile)
    if profile == "production":
        monkeypatch.setenv("FAMILY_CAPACITY", "6")
    else:
        monkeypatch.delenv("FAMILY_CAPACITY", raising=False)
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(tmp_path))
    (tmp_path / "family-control").write_text(SYNTH_KEY, encoding="utf-8")
    db_path = tmp_path / "family.sqlite"
    b = Bindings(db_path)
    svc = FakeAccountService(tmp_path / "accounts")
    svc.add_fake("acc_one", email="alice@example.invalid", tier="Pro")
    svc.add_fake("acc_two", email="bob@example.invalid", tier="Ultra")
    rotator = FakeRotator()
    rotator.add_account("acc_one")
    rotator.add_account("acc_two")
    family = SimpleNamespace(bindings=b, service=svc, clients={})
    monkeypatch.setattr(app.state, "family", family, raising=False)
    monkeypatch.setattr(runtime_state, "rotator", rotator, raising=False)
    monkeypatch.setattr(settings, "web_password", "local")
    return family, db_path, rotator


def test_mask_email_variants():
    assert mask_email("alice@example.invalid") == "al***@e***.invalid"
    assert mask_email("a@b.invalid") == "*@*.invalid"
    assert mask_email("ab@xy.invalid") == "a*@x***.invalid"
    assert mask_email("plain") == "p***"
    assert mask_email("") == ""
    assert mask_email(None) == ""


def test_audit_redaction_and_missing_table(tmp_path):
    legacy_path = tmp_path / "legacy.sqlite"
    conn = sqlite3.connect(legacy_path)
    conn.execute("CREATE TABLE dummy (id INTEGER)")
    conn.commit()
    assert record_audit(conn, actor="test", action="noop", target_type="x") is False
    assert query_audit(legacy_path) == {"total": 0, "items": []}
    conn.close()

    b_path = tmp_path / "modern.sqlite"
    with pytest.MonkeyPatch.context() as mp:
        mp.setenv("FAMILY_PROFILE", "testing")
        b = Bindings(b_path)
        ok = record_audit(
            b.db,
            actor="admin",
            action="test_op",
            target_type="slot",
            target_id="slot:1",
            detail={
                "slot": 1,
                "note": "x" * 300,
                "cookie_raw": "should-strip",
                "user_email": "alice@example.invalid",
                "nested": {
                    "ok": True,
                    "access_token": "strip-me",
                    "prompt_text": "strip-me",
                    "inject_text": "strip-me",
                    "secret_val": "strip-me",
                    "password": "strip-me",
                    "content": "strip-me",
                },
            },
        )
        assert ok is True
        res = query_audit(b_path, action="test_op", target_type="slot")
        assert res["total"] == 1
        item = res["items"][0]
        assert item["actor"] == "admin"
        assert item["detail"]["slot"] == 1
        assert len(item["detail"]["note"]) == 160
        assert "cookie_raw" not in item["detail"]
        assert "user_email" not in item["detail"]
        assert item["detail"]["nested"] == {"ok": True}
        b.close()


def test_registry_crud_secrets_layout_seed_health_and_bundle(tmp_path, monkeypatch):
    family, db_path, _ = _make_family(tmp_path, monkeypatch, profile="testing")
    db = family.bindings.db
    try:
        # Secret rejection
        fake_sk = "sk-" + "A" * 24
        fake_cookie = "SAPISID" + "=secretval"
        fake_pem = "-----BEGIN " + "PRIVATE KEY-----"
        for bad in (fake_sk, fake_cookie, fake_pem):
            with pytest.raises(ValueError, match="敏感凭据"):
                upsert_member_profile(db, {"member_id": 2, "notes": bad})

        # Member profile CRUD
        prof = upsert_member_profile(
            db,
            {
                "member_id": 2,
                "slot": 1,
                "display_name": "测试成员",
                "contact": "@synth",
                "client_app": "Cherry",
                "tags": ["VIP", "测试", "VIP"],
                "status": "active",
            },
        )
        assert prof["tags"] == ["VIP", "测试"]
        assert len(read_registry(db_path)["member_profiles"]) == 1
        assert delete_member_profile(db, 2) is True
        assert read_registry(db_path)["member_profiles"] == []

        # Topology seed (idempotent unless force=True)
        seeded = seed_default_topology(db)
        assert seeded["seeded"] is True and seeded["nodes"] == 8 and seeded["links"] == 9
        seeded2 = seed_default_topology(db, force=False)
        assert seeded2["seeded"] is False and seeded2["nodes"] == 8

        # Node & link CRUD
        n = upsert_node(
            db,
            {
                "id": "extra-node-1",
                "name": "备用节点",
                "category": "relay",
                "ssh_alias": "extra-node-1",
                "services": ["haproxy"],
                "metrics": {"load1": 0.25},
                "pos_x": 400,
                "pos_y": 500,
            },
        )
        assert n["id"] == "extra-node-1"
        lnk = upsert_link(
            db,
            {
                "id": "lnk-extra",
                "source_id": "client-apps",
                "target_id": "extra-node-1",
                "protocol": "https",
                "animated": False,
            },
        )
        assert lnk["animated"] is False
        with pytest.raises(ValueError, match="不能相同"):
            upsert_link(
                db, {"id": "self-loop", "source_id": "client-apps", "target_id": "client-apps"}
            )

        # Layout save with clamping
        updated = save_layout(db, [{"id": "extra-node-1", "pos_x": 99999, "pos_y": -99999}])
        assert updated == 1
        node_after = next(
            x for x in read_registry(db_path)["nodes"] if x["id"] == "extra-node-1"
        )
        assert node_after["pos_x"] == 8000.0 and node_after["pos_y"] == -4000.0

        # Health snapshot import
        report = {
            "checked_at": "2026-12-26T17:00:00+08:00",
            "hosts": {
                "demo-node-d": {
                    "ok": True,
                    "role": "opt_relay",
                    "load1": 0.42,
                    "mem_avail_mb": 900,
                    "mem_total_mb": 2048,
                    "disk_pct": 35,
                    "bw_month_gb": 120.5,
                    "bw_limit_gb": 500.0,
                    "services": {"haproxy": "active", "vnstat": "active"},
                },
                "demo-relay-a": {
                    "ok": True,
                    "role": "relay",
                    "load1": 0.1,
                    "mem_avail_mb": 100,
                    "mem_total_mb": 512,
                    "disk_pct": 20,
                    "services": {"haproxy": "active"},
                },
                "demo-node-b": {
                    "ok": False,
                    "error": "timeout",
                },
                "unknown-vps-99": {"ok": True, "services": {}},
            },
            "public": [],
        }
        imp = import_health_snapshot(db, report)
        assert set(imp["updated_nodes"]) == {
            "demo-node-d",
            "demo-relay-a",
            "demo-node-b",
        }
        assert imp["unmatched_hosts"] == ["unknown-vps-99"]
        nodes_by_id = {x["id"]: x for x in read_registry(db_path)["nodes"]}
        assert nodes_by_id["demo-node-d"]["status"] == "online"
        assert nodes_by_id["demo-node-d"]["bandwidth_used_gb"] == 120.5
        assert nodes_by_id["demo-relay-a"]["status"] == "degraded"
        assert nodes_by_id["demo-node-b"]["status"] == "offline"

        assert delete_link(db, "lnk-extra") is True
        assert delete_node(db, "extra-node-1") is True

        # Registry bundle import
        res_bundle = import_registry_bundle(
            db,
            {
                "member_profiles": [{"member_id": 3, "slot": 2, "display_name": "成员三"}],
                "nodes": [{"id": "client-apps", "name": "客户端(更新)", "category": "client"}],
                "links": [],
            },
            merge=True,
        )
        assert res_bundle == {"member_profiles": 1, "nodes": 1, "links": 0}
        assert read_registry(db_path, include_infra=False)["nodes"] == []
    finally:
        family.bindings.close()


@pytest.mark.asyncio
async def test_initial_bind_unbind_and_prod_guards(tmp_path, monkeypatch):
    family, db_path, _ = _make_family(tmp_path, monkeypatch, profile="production")
    b = family.bindings
    try:
        # Admin member ID 1 rejected in production
        with pytest.raises(ValueError):
            await change(
                family,
                1,
                Change(action="initial_bind", paused=True, account="acc_one", member=1),
            )
        # shared=True rejected in production
        with pytest.raises(ValueError):
            await change(
                family,
                1,
                Change(
                    action="initial_bind",
                    paused=True,
                    account="acc_one",
                    member=2,
                    shared=True,
                ),
            )
        # Valid initial_bind (paused=False resumes immediately)
        await change(
            family,
            1,
            Change(action="initial_bind", paused=False, account="acc_one", member=2),
        )
        assert lines(b)[0]["slot"] == 1 and not lines(b)[0]["paused"]
        # Exclusive account rejected on slot 2
        with pytest.raises(ValueError):
            await change(
                family,
                2,
                Change(action="initial_bind", paused=True, account="acc_one", member=3),
            )
        # Unbind while unpaused rejected
        ver = lines(b)[0]["version"]
        with pytest.raises(ValueError):
            await change(family, 1, Change(action="unbind", version=ver, paused=False))
        # Pause then unbind while in-flight rejected
        await change(family, 1, Change(action="pause", version=ver, paused=False))
        await change(family, 1, Change(action="unbind", version=ver, paused=True))
        assert lines(b) == []
        # Audit recorded actions
        aud = query_audit(db_path)
        assert aud["total"] >= 3
    finally:
        b.close()


@pytest.mark.asyncio
async def test_manage_import_duplicate_and_actions(tmp_path, monkeypatch):
    family, _db_path, rotator = _make_family(tmp_path, monkeypatch, profile="testing")
    b = family.bindings
    try:
        b.bind(1, 2, "acc_one", shared=True)
        b.pause(1, False)

        raw_cookies = json.dumps(
            [{"name": "SID", "value": "mock1", "domain": ".google.com"}]
        )

        async def probe_ok(_cookies, auth_user="0"):
            return "charlie@example.invalid"

        async def probe_dup(_cookies, auth_user="0"):
            return "alice@example.invalid"

        async def probe_tier(_cookies, auth_user="0", default=None):
            return "Ultra"

        imported = await import_new_account(
            family,
            runtime_state,
            raw_cookies,
            notes="新导入",
            probe_email=probe_ok,
            probe_tier=probe_tier,
        )
        assert imported["email_masked"] == "ch***@e***.invalid"
        assert imported["tier"] == "Ultra"

        # Duplicate rejected with 409
        with pytest.raises(SelfImportError) as exc_info:
            await import_new_account(
                family,
                runtime_state,
                raw_cookies,
                probe_email=probe_dup,
                probe_tier=probe_tier,
            )
        assert exc_info.value.status == 409

        # Toggle guard on active bound slot
        with pytest.raises(SelfImportError) as exc_info:
            await execute_account_action(
                family, runtime_state, "acc_one", "toggle", {"enabled": False}
            )
        assert exc_info.value.status == 409
        res = await execute_account_action(
            family, runtime_state, "acc_one", "toggle", {"enabled": False, "force": True}
        )
        assert res["enabled"] is False

        # Tier update & notes validation
        await execute_account_action(
            family, runtime_state, "acc_two", "tier", {"tier": "Ultra_20X"}
        )
        assert family.service.get_account("acc_two").tier == "Ultra_20X"
        await execute_account_action(
            family, runtime_state, "acc_two", "notes", {"notes": "ok\x00note"}
        )
        assert family.service.get_account("acc_two").notes == "oknote"

        # Clear cooldown + expired
        rotator.stats["acc_two"].session_expired = True
        rotator.stats["acc_two"]._cooldown = 120.0
        await execute_account_action(
            family,
            runtime_state,
            "acc_two",
            "clear_cooldown",
            {"clear_expired": True},
        )
        assert rotator.stats["acc_two"].session_expired is False
        assert rotator.stats["acc_two"]._cooldown == 0.0

        # Delete guard refuses bound account, allows unbound
        with pytest.raises(SelfImportError) as exc_info:
            await execute_account_action(family, runtime_state, "acc_one", "delete", {})
        assert exc_info.value.status == 409
        await execute_account_action(family, runtime_state, "acc_two", "delete", {})
        assert family.service.get_account("acc_two") is None
        assert "acc_two" in rotator.removed
    finally:
        b.close()


@pytest.mark.asyncio
async def test_diagnostics_and_control_routes_privacy(tmp_path, monkeypatch):
    family, db_path, _ = _make_family(tmp_path, monkeypatch, profile="testing")
    b = family.bindings
    try:
        b.bind(1, 2, "acc_one", shared=True)
        b.pause(1, False)
        rec = Usage(b.db, 1)
        rec.start("gemini-4-neon", True, False)
        rec.route = ("native", "disabled", False, False, False, None)
        rec.round = 1
        rec.dispatch()
        rec.observe(1, "hello", "", [], [])
        rec.counts = {"prompt_tokens": 120, "completion_tokens": 30}
        rec.outcome = "parsed"
        rec.finish("reported")
        rec.delivery = "valid_output"
        rec.close()

        now_ms = time.time_ns() // 1_000_000
        start_ms = now_ms - 3600 * 1000
        end_ms = now_ms + 60 * 1000

        an = group_analytics(db_path, start_ms=start_ms, end_ms=end_ms)
        assert an["bucket"] == "hour"
        assert an["totals"]["requests"] == 1
        assert an["totals"]["total_tokens"] == 150
        assert "member" not in an["by_slot"][0]

        reqs = recent_requests(db_path, slot=1)
        assert reqs["total"] == 1
        assert reqs["items"][0]["output_tokens"] == 30

        hist = binding_history(db_path, slot=1)
        assert hist["bindings"][0]["account"] == "acc_one"

        rules = quota_pools_info(now_ms)
        assert "gemini-4-neon" in rules["quota_pools"]
        assert len(rules["request_guard_limits"]) == 4

        # Exercise HTTP routes via bridge auth
        headers = {"x-family-control": SYNTH_KEY}
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            # Auth required
            assert (await client.get("/api/family/control/accounts")).status_code == 403

            ov = await client.get("/api/family/control", headers=headers)
            assert ov.status_code == 200
            assert "no-store" in ov.headers["cache-control"]
            ov_json = ov.json()
            assert "name" not in ov_json["accounts"][0]
            assert "member" not in ov_json["lines"][0]
            assert ov_json["accounts"][0]["email_masked"] == "al***@e***.invalid"
            assert ov_json["profile"] == "testing"
            assert "active_models" in ov_json

            accs = await client.get("/api/family/control/accounts", headers=headers)
            assert accs.status_code == 200
            raw_text = accs.text
            assert "acc_one" not in raw_text
            assert "alice@example.invalid" not in raw_text
            assert _alias(SYNTH_KEY.encode(), "acc_one") in raw_text

            hist_resp = await client.get("/api/family/control/history", headers=headers)
            assert hist_resp.status_code == 200
            assert "acc_one" not in hist_resp.text
            assert hist_resp.json()["bindings"][0]["account"] == _alias(
                SYNTH_KEY.encode(), "acc_one"
            )

            assert (
                await client.get(
                    f"/api/family/control/analytics?start_ms={start_ms}&end_ms={end_ms}",
                    headers=headers,
                )
            ).status_code == 200
            assert (
                await client.get("/api/family/control/requests", headers=headers)
            ).status_code == 200
            assert (
                await client.get("/api/family/control/audit", headers=headers)
            ).status_code == 200
            assert (
                await client.get("/api/family/control/channel-rules", headers=headers)
            ).status_code == 200

            reg_post = await client.post(
                "/api/family/control/registry",
                headers=headers,
                json={"action": "topology_seed", "data": {}},
            )
            assert reg_post.status_code == 200 and reg_post.json()["seeded"] is True
            snap_post = await client.post(
                "/api/family/control/registry",
                headers=headers,
                json={
                    "action": "health_snapshot_import",
                    "data": {
                        "checked_at": "2026-12-26 18:00:00 CST",
                        "hosts": {
                            "demo-node-a": {
                                "ok": True,
                                "load1": 0.35,
                                "mem_avail_mb": 4800,
                                "mem_total_mb": 8000,
                                "disk_pct": 42,
                                "wg_age_sec": 29,
                                "uptime": "up 12 days",
                                "services": {"family-backend": "active"},
                            }
                        },
                        "public": [
                            {
                                "name": "main_family",
                                "status": 200,
                                "expected": 200,
                                "latency_s": 0.21,
                                "ok": True,
                                "severity": "critical",
                            }
                        ],
                    },
                },
            )
            assert snap_post.status_code == 200
            assert snap_post.json()["public_count"] == 1
            bad_snap = await client.post(
                "/api/family/control/registry",
                headers=headers,
                json={
                    "action": "health_snapshot_import",
                    "data": {
                        "checked_at": "2026-12-26 18:00:00 CST",
                        "hosts": {},
                        "public": [
                            {
                                "name": "bad",
                                "error": "SAPISID" + "=mock_sensitive_value_12345",
                            }
                        ],
                    },
                },
            )
            assert bad_snap.status_code == 400
            reg_get = await client.get("/api/family/control/registry", headers=headers)
            assert reg_get.status_code == 200
            reg_json = reg_get.json()
            assert len(reg_json["nodes"]) == 8
            assert reg_json["health_meta"]["checked_at"] == "2026-12-26 18:00:00 CST"
            assert reg_json["health_meta"]["public"][0]["name"] == "main_family"
            assert reg_json["health_meta"]["public"][0]["latency_s"] == 0.21
            prod_node = next(
                n for n in reg_json["nodes"] if n["id"] == "demo-node-a"
            )
            assert prod_node["metrics"]["uptime"] == "up 12 days"
            assert prod_node["metrics"]["mem_avail_mb"] == 4800

            # provider_url safe validation
            ok_url = await client.post(
                "/api/family/control/registry",
                headers=headers,
                json={
                    "action": "node_upsert",
                    "data": {
                        "id": "demo-node-a",
                        "name": "主网关",
                        "category": "gateway",
                        "provider_url": "https://billing.example.test/renew",
                    },
                },
            )
            assert ok_url.status_code == 200
            assert ok_url.json()["item"]["provider_url"] == "https://billing.example.test/renew"
            for bad_url in (
                "javascript:alert(1)",
                "data:text/html,hi",
                "https://" + "user:pass@example.invalid",
            ):
                bad_resp = await client.post(
                    "/api/family/control/registry",
                    headers=headers,
                    json={
                        "action": "node_upsert",
                        "data": {
                            "id": "demo-node-a",
                            "name": "主网关",
                            "category": "gateway",
                            "provider_url": bad_url,
                        },
                    },
                )
                assert bad_resp.status_code == 400

            # Initial bind via HTTP bridge using aliased account ID
            alias_two = _alias(SYNTH_KEY.encode(), "acc_two")
            ib = await client.post(
                "/api/family/control/2",
                headers=headers,
                json={
                    "action": "initial_bind",
                    "paused": True,
                    "account": alias_two,
                    "member": 3,
                    "shared": True,
                },
            )
            assert ib.status_code == 200
            assert any(r["slot"] == 2 for r in lines(b))

            # Dynamic N-group scopes: family03 and family04 accepted, invalid scopes rejected
            for good_scope in ("family03", "family04"):
                ok_scope = await client.post(
                    "/api/family/control/registry",
                    headers=headers,
                    json={
                        "action": "node_upsert",
                        "data": {
                            "id": f"fg-backend-{good_scope[-2:]}",
                            "name": f"{good_scope} 后端",
                            "category": "backend",
                            "group_scope": good_scope,
                        },
                    },
                )
                assert ok_scope.status_code == 200
                assert ok_scope.json()["item"]["group_scope"] == good_scope

            for bad_scope in ("family00", "family3", "family999", "other_group"):
                bad_scope_resp = await client.post(
                    "/api/family/control/registry",
                    headers=headers,
                    json={
                        "action": "node_upsert",
                        "data": {
                            "id": "bad-scope-node",
                            "name": "非法分组",
                            "category": "backend",
                            "group_scope": bad_scope,
                        },
                    },
                )
                assert bad_scope_resp.status_code == 400
    finally:
        b.close()
