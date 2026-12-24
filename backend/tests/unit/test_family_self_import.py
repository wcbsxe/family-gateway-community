import json
from datetime import UTC, datetime
from types import SimpleNamespace

import httpx
import pytest

from aistudio_api.api import routes_family
from aistudio_api.api.app import app
from aistudio_api.family.bindings import Bindings
from aistudio_api.family.self_import import (
    SelfImportError,
    extract_single_cookie_input,
    renew_member_cookies,
    renew_slot_cookies,
)


class FakeStats:
    def __init__(self, expired=True):
        self.session_expired = expired

    def get_cooldown_remaining(self, model):
        return 0


class FakeRotator:
    def __init__(self):
        self.added = []
        self.cleared = []
        self.stats = {"acc_1": FakeStats(expired=True)}

    def add_account(self, aid):
        self.added.append(aid)

    def clear_cooldown(self, aid):
        self.cleared.append(aid)
        if aid in self.stats:
            self.stats[aid].session_expired = False

    def get_account_stats(self, aid):
        return self.stats.get(aid)


class FakeService:
    def __init__(self, tmp_path):
        self.tmp_path = tmp_path
        (tmp_path / "acc_1").mkdir()
        (tmp_path / "acc_1" / "auth.json").write_text("{}", encoding="utf-8")
        self.accounts = {
            "acc_1": SimpleNamespace(
                id="acc_1",
                name="Member One",
                email="member1@example.org",
                auth_user="0",
                tier="Ultra",
                enabled=True,
                group="default",
                notes="",
                last_used="2026-12-23T00:00:00+00:00",
            )
        }
        self.active = "acc_1"
        self.saved_calls = []
        self.activated = []

    def get_account(self, aid):
        return self.accounts.get(aid)

    def get_active_account(self):
        return self.accounts.get(self.active) if self.active else None

    def get_account_auth_path(self, aid):
        return self.tmp_path / aid / "auth.json"

    def save_account_from_cookies(self, **kwargs):
        self.saved_calls.append(kwargs)
        acc = self.accounts[kwargs["account_id"]]
        acc.tier = kwargs["tier"]
        acc.last_used = datetime.now(UTC).isoformat()
        return acc

    async def activate_account(self, aid, session):
        self.activated.append((aid, session))
        return self.accounts.get(aid)


@pytest.fixture
def env(tmp_path):
    bindings = Bindings(tmp_path / "family.db")
    bindings.bind(1, 2, "acc_1")
    bindings.pause(1, False)
    service = FakeService(tmp_path)
    rotator = FakeRotator()
    client = SimpleNamespace(session=object())
    family = SimpleNamespace(bindings=bindings, service=service, key="chan-key")
    rt = SimpleNamespace(rotator=rotator, client=client)
    yield family, rt, service, rotator
    bindings.close()


def test_extract_single_cookie_input_variants():
    arr = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])
    assert len(extract_single_cookie_input(arr)["cookies"]) == 1

    bundle_one = json.dumps({"accounts": [{"name": "A", "cookies": arr}]})
    assert len(extract_single_cookie_input(bundle_one)["cookies"]) == 1

    bundle_two = json.dumps(
        {"accounts": [{"cookies": arr}, {"cookies": arr}]}
    )
    with pytest.raises(SelfImportError) as exc:
        extract_single_cookie_input(bundle_two)
    assert exc.value.status == 400

    with pytest.raises(SelfImportError) as empty_exc:
        extract_single_cookie_input("   ")
    assert empty_exc.value.status == 400

    with pytest.raises(SelfImportError) as big_exc:
        extract_single_cookie_input("a" * (256 * 1024 + 1))
    assert big_exc.value.status == 400


@pytest.mark.asyncio
async def test_renew_success_in_place_and_clears_expired(env):
    family, rt, service, rotator = env
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    async def ok_email(cookies, auth_user="0"):
        assert auth_user == "0"
        return "member1@example.org"

    async def fail_tier(cookies, auth_user="0", default=None):
        raise RuntimeError("transient")

    result = await renew_member_cookies(
        family, rt, 2, raw, probe_email=ok_email, probe_tier=fail_tier
    )
    assert result["ok"] is True
    assert result["cookie_count"] == 1
    assert result["health"]["state"] == "pending"
    assert len(service.saved_calls) == 1
    saved = service.saved_calls[0]
    assert saved["account_id"] == "acc_1"
    assert saved["tier"] == "Ultra"
    assert rotator.cleared == ["acc_1"]
    assert len(service.activated) == 1
    assert "email" not in json.dumps(result)
    assert "acc_1" not in json.dumps(result)


@pytest.mark.asyncio
async def test_renew_rejections_and_guards(env):
    family, rt, service, _rotator = env
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    async def wrong_email(cookies, auth_user="0"):
        return "member2@example.org"

    async def no_email(cookies, auth_user="0"):
        return None

    async def ok_email(cookies, auth_user="0"):
        return "member1@example.org"

    with pytest.raises(SelfImportError) as e1:
        await renew_member_cookies(family, rt, 2, raw, probe_email=wrong_email)
    assert e1.value.status == 403

    with pytest.raises(SelfImportError) as e2:
        await renew_member_cookies(family, rt, 2, raw, probe_email=no_email)
    assert e2.value.status == 400

    with pytest.raises(SelfImportError) as e3:
        await renew_member_cookies(family, rt, 99, raw, probe_email=ok_email)
    assert e3.value.status == 403

    family.bindings.pause(1, True)
    with pytest.raises(SelfImportError) as e4:
        await renew_member_cookies(family, rt, 2, raw, probe_email=ok_email)
    assert e4.value.status == 403
    family.bindings.pause(1, False)

    family.bindings.draining[1] = object()
    with pytest.raises(SelfImportError) as e5:
        await renew_member_cookies(family, rt, 2, raw, probe_email=ok_email)
    assert e5.value.status == 409
    del family.bindings.draining[1]

    service.accounts["acc_1"].enabled = False
    with pytest.raises(SelfImportError) as e6:
        await renew_member_cookies(family, rt, 2, raw, probe_email=ok_email)
    assert e6.value.status == 403
    service.accounts["acc_1"].enabled = True

    service.accounts["acc_1"].email = ""
    with pytest.raises(SelfImportError) as e7:
        await renew_member_cookies(family, rt, 2, raw, probe_email=ok_email)
    assert e7.value.status == 409
    service.accounts["acc_1"].email = "member1@example.org"

    async def racy_email(cookies, auth_user="0"):
        family.bindings.pause(1, True)
        return "member1@example.org"

    with pytest.raises(SelfImportError) as e8:
        await renew_member_cookies(family, rt, 2, raw, probe_email=racy_email)
    assert e8.value.status == 409
    assert not service.saved_calls


@pytest.mark.asyncio
async def test_route_me_cookies_auth_and_headers(env, monkeypatch):
    family, rt, _service, _rotator = env
    monkeypatch.setattr(app.state, "family", family, raising=False)
    monkeypatch.setattr(routes_family, "runtime_state", rt)

    async def fake_renew(fam, rts, member, raw_text):
        assert member == 2
        return {"ok": True, "cookie_count": 2, "health": {"state": "pending", "cooldowns": {}}}

    monkeypatch.setattr(routes_family, "renew_member_cookies", fake_renew)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 12345)),
        base_url="http://test",
    ) as c:
        bad = await c.post(
            "/api/family/me/cookies",
            headers={"x-family-member": "2", "x-goog-api-key": "wrong"},
            json={"cookies": "SID=mock1"},
        )
        assert bad.status_code == 401

        ok = await c.post(
            "/api/family/me/cookies",
            headers={"x-family-member": "2", "x-goog-api-key": "chan-key"},
            json={"cookies": "SID=mock1"},
        )
        assert ok.status_code == 200
        assert "no-store" in ok.headers["cache-control"]
        assert ok.json()["ok"] is True
        assert "example.test" not in ok.text


@pytest.mark.asyncio
async def test_admin_renew_slot_cookies_allows_paused_and_keeps_guards(env):
    family, rt, _service, rotator = env
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    async def ok_email(cookies, auth_user="0"):
        return "member1@example.org"

    async def wrong_email(cookies, auth_user="0"):
        return "member2@example.org"

    # Paused slot allowed for admin renewal, and paused state is preserved
    family.bindings.pause(1, True)
    result = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email
    )
    assert result["ok"] is True
    assert rotator.cleared == ["acc_1"]
    paused = family.bindings.db.execute("SELECT paused FROM slots WHERE id=1").fetchone()[0]
    assert paused == 1

    with pytest.raises(SelfImportError) as mismatch:
        await renew_slot_cookies(family, rt, 1, raw, probe_email=wrong_email)
    assert mismatch.value.status == 403

    with pytest.raises(SelfImportError) as unbound:
        await renew_slot_cookies(family, rt, 2, raw, probe_email=ok_email)
    assert unbound.value.status == 403


@pytest.mark.asyncio
async def test_route_admin_slot_cookies_auth_and_bounds(env, monkeypatch, tmp_path):
    family, rt, _service, _rotator = env
    cred_dir = tmp_path / "creds"
    cred_dir.mkdir()
    ctrl_key = "k" * 32
    (cred_dir / "family-control").write_text(ctrl_key, encoding="utf-8")
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(cred_dir))
    monkeypatch.setattr(app.state, "family", family, raising=False)
    monkeypatch.setattr(routes_family, "runtime_state", rt)

    async def fake_renew_slot(fam, rts, slot, raw_text):
        assert slot == 1
        return {"ok": True, "cookie_count": 2, "health": {"state": "pending", "cooldowns": {}}}

    monkeypatch.setattr(routes_family, "renew_slot_cookies", fake_renew_slot)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 12345)),
        base_url="http://test",
    ) as c:
        denied = await c.post(
            "/api/family/control/1/cookies",
            headers={"x-family-control": "bad"},
            json={"cookies": "SID=mock1"},
        )
        assert denied.status_code == 403

        bad_slot = await c.post(
            "/api/family/control/99/cookies",
            headers={"x-family-control": ctrl_key},
            json={"cookies": "SID=mock1"},
        )
        assert bad_slot.status_code == 400

        ok = await c.post(
            "/api/family/control/1/cookies",
            headers={"x-family-control": ctrl_key},
            json={"cookies": "SID=mock1"},
        )
        assert ok.status_code == 200
        assert "no-store" in ok.headers["cache-control"]
        assert ok.json()["ok"] is True


@pytest.mark.asyncio
async def test_verify_probe_outcomes(env):
    from aistudio_api.domain.errors import AuthError, SessionExpiredError

    family, rt, service, rotator = env
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    async def ok_email(_cookies, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_cookies, auth_user="0", default=None):
        return "Ultra"

    async def probe_dead(_cookies):
        return False, "signed_out"

    async def probe_alive(_cookies):
        return True, "ok"

    def record_exp(aid, model=None):
        rotator.stats[aid].session_expired = True

    rotator.record_session_expired = record_exp

    # 1. Success -> valid_output ledger entry, health becomes ok
    async def probe_ok(_fam, _info, _saved):
        return True, {"prompt_tokens": 2, "completion_tokens": 1}

    res_ok = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, verify_probe=probe_ok
    )
    assert res_ok["verified"] is True
    assert res_ok["health"]["state"] == "ok"
    assert "登录正常" in res_ok["verify_note"]

    # 2. SessionExpiredError + dead session probe -> marks expired again
    async def probe_expired(_fam, _info, _saved):
        raise SessionExpiredError("expired")

    res_exp = await renew_slot_cookies(
        family,
        rt,
        1,
        raw,
        probe_email=ok_email,
        probe_tier=ok_tier,
        verify_probe=probe_expired,
        probe_session=probe_dead,
    )
    assert res_exp["verified"] is False
    assert res_exp["health"]["state"] == "expired"
    assert "仍无效" in res_exp["verify_note"]

    # 3. SessionExpiredError + alive session probe -> stays pending (no false lock)
    res_alive = await renew_slot_cookies(
        family,
        rt,
        1,
        raw,
        probe_email=ok_email,
        probe_tier=ok_tier,
        verify_probe=probe_expired,
        probe_session=probe_alive,
    )
    assert res_alive["verified"] is False
    assert res_alive["health"]["state"] == "pending"
    assert "待验证" in res_alive["verify_note"]

    # 4. Transient AuthError (403) during cold verify -> stays pending (no false lock)
    async def probe_403(_fam, _info, _saved):
        raise AuthError("transient 403")

    res_403 = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, verify_probe=probe_403
    )
    assert res_403["verified"] is False
    assert res_403["health"]["state"] == "pending"

    # 5. Transient timeout -> stays pending (never marks expired)
    async def probe_timeout(_fam, _info, _saved):
        raise TimeoutError("upstream slow")

    res_tmp = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, verify_probe=probe_timeout
    )
    assert res_tmp["verified"] is False
    assert res_tmp["health"]["state"] == "pending"
    assert "待验证" in res_tmp["verify_note"]

    # 6. Preserve Ultra_20X when probe returns Ultra
    service.accounts["acc_1"].tier = "Ultra_20X"
    res_20x = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, verify_probe=probe_ok
    )
    assert res_20x["ok"] is True
    assert service.saved_calls[-1]["tier"] == "Ultra_20X"
