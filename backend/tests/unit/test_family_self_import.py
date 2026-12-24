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
                cookie_id="ck_init",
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

    def is_cookie_generation_current(self, aid, cookie_id):
        acc = self.accounts.get(aid)
        return acc is not None and acc.cookie_id == cookie_id

    def save_account_from_cookies(self, **kwargs):
        import time

        self.saved_calls.append(kwargs)
        acc = self.accounts[kwargs["account_id"]]
        acc.tier = kwargs["tier"]
        if kwargs.get("cookie_id"):
            acc.cookie_id = kwargs["cookie_id"]
        now_ns = time.time_ns()
        acc.last_used = (
            datetime.fromtimestamp(now_ns // 1_000_000_000, UTC)
            .replace(microsecond=(now_ns // 1_000) % 1_000_000)
            .isoformat()
        )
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
        return "MEMBER1@example.org"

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
        return "other@example.org"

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
        return "other@example.org"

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


@pytest.mark.asyncio
async def test_presave_concurrent_cookie_id_guard_and_cross_actor(env):
    import asyncio

    family, rt, service, _rotator = env
    raw_a = json.dumps([{"name": "SID", "value": "old_a", "domain": ".google.com"}])
    raw_b = json.dumps([{"name": "SID", "value": "new_b", "domain": ".google.com"}])

    a_probing = asyncio.Event()
    release_a = asyncio.Event()

    async def slow_email_a(_cookies, auth_user="0"):
        a_probing.set()
        await release_a.wait()
        return "member1@example.org"

    async def fast_email_b(_cookies, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_cookies, auth_user="0", default=None):
        return "Ultra"

    async def ok_probe(_fam, _info, _saved):
        return True, {"prompt_tokens": 2, "completion_tokens": 1}

    # Scenario 1a: earlier member renewal A hangs in probe_email while B saves first
    task_a = asyncio.create_task(
        renew_member_cookies(
            family, rt, 2, raw_a, probe_email=slow_email_a, probe_tier=ok_tier, verify_probe=ok_probe
        )
    )
    await a_probing.wait()
    res_b = await renew_member_cookies(
        family, rt, 2, raw_b, probe_email=fast_email_b, probe_tier=ok_tier, verify_probe=ok_probe
    )
    assert res_b["ok"] is True
    saved_cookie_b = service.accounts["acc_1"].cookie_id
    release_a.set()
    with pytest.raises(SelfImportError) as exc_a:
        await task_a
    assert exc_a.value.status == 409
    assert service.accounts["acc_1"].cookie_id == saved_cookie_b
    assert len(service.saved_calls) == 1

    # Scenario 1b: admin & member renew concurrently (admin hangs before save, member wins)
    service.saved_calls.clear()
    a_probing.clear()
    release_a.clear()
    task_admin = asyncio.create_task(
        renew_slot_cookies(
            family, rt, 1, raw_a, probe_email=slow_email_a, probe_tier=ok_tier, verify_probe=ok_probe
        )
    )
    await a_probing.wait()
    res_member = await renew_member_cookies(
        family, rt, 2, raw_b, probe_email=fast_email_b, probe_tier=ok_tier, verify_probe=ok_probe
    )
    assert res_member["ok"] is True
    winner_cookie_id = service.accounts["acc_1"].cookie_id
    release_a.set()
    with pytest.raises(SelfImportError) as exc_admin:
        await task_admin
    assert exc_admin.value.status == 409
    assert service.accounts["acc_1"].cookie_id == winner_cookie_id
    assert len(service.saved_calls) == 1


@pytest.mark.asyncio
async def test_postsave_stale_failure_never_expires_newer_credentials(env):
    import asyncio

    from aistudio_api.domain.errors import SessionExpiredError
    from aistudio_api.family.admin import health

    family, rt, service, rotator = env
    raw_a = json.dumps([{"name": "SID", "value": "old_a", "domain": ".google.com"}])
    raw_b = json.dumps([{"name": "SID", "value": "new_b", "domain": ".google.com"}])
    rotator.record_session_expired = lambda aid, model=None: setattr(
        rotator.stats[aid], "session_expired", True
    )

    async def ok_email(_cookies, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_cookies, auth_user="0", default=None):
        return "Ultra"

    async def probe_dead(_cookies):
        return False, "signed_out"

    a_in_verify = asyncio.Event()
    release_a = asyncio.Event()

    async def stale_fail_probe(_fam, _info, _saved):
        a_in_verify.set()
        await release_a.wait()
        raise SessionExpiredError("stale 401")

    async def ok_probe(_fam, _info, _saved):
        return True, {"prompt_tokens": 3, "completion_tokens": 2}

    task_a = asyncio.create_task(
        renew_member_cookies(
            family,
            rt,
            2,
            raw_a,
            probe_email=ok_email,
            probe_tier=ok_tier,
            verify_probe=stale_fail_probe,
            probe_session=probe_dead,
        )
    )
    await a_in_verify.wait()

    res_b = await renew_slot_cookies(
        family, rt, 1, raw_b, probe_email=ok_email, probe_tier=ok_tier, verify_probe=ok_probe
    )
    assert res_b["verified"] is True
    assert res_b["health"]["state"] == "ok"

    release_a.set()
    res_a = await task_a
    assert res_a["verified"] is False
    assert rotator.stats["acc_1"].session_expired is False
    cur_health = health(
        family.bindings.db,
        service.get_account("acc_1"),
        rotator.get_account_stats("acc_1"),
        True,
    )
    assert cur_health["state"] == "ok"


@pytest.mark.asyncio
async def test_postsave_stale_success_keeps_consumption_but_health_stays_pending(env):
    import asyncio

    from aistudio_api.family.admin import health

    family, rt, service, rotator = env
    raw_a = json.dumps([{"name": "SID", "value": "old_a", "domain": ".google.com"}])
    raw_b = json.dumps([{"name": "SID", "value": "new_b", "domain": ".google.com"}])

    a_dispatched = asyncio.Event()
    release_a = asyncio.Event()

    async def fake_route(_binding):
        class FakeClient:
            async def prepare_request(self, **_kwargs):
                return object()

            async def generate_content(self, **_kwargs):
                a_dispatched.set()
                await release_a.wait()
                return SimpleNamespace(
                    text="OK",
                    usage={"prompt_tokens": 5, "completion_tokens": 3},
                )

        return SimpleNamespace(client=FakeClient(), ctx=object())

    family.route = fake_route

    async def ok_email(_cookies, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_cookies, auth_user="0", default=None):
        return "Ultra"

    async def skip_probe_fail(_fam, _info, _saved):
        raise TimeoutError("b not yet verified")

    task_a = asyncio.create_task(
        renew_member_cookies(
            family, rt, 2, raw_a, probe_email=ok_email, probe_tier=ok_tier
        )
    )
    await a_dispatched.wait()

    # B saves newer credentials while A's upstream generation is still in flight; B is pending.
    res_b = await renew_slot_cookies(
        family,
        rt,
        1,
        raw_b,
        probe_email=ok_email,
        probe_tier=ok_tier,
        verify_probe=skip_probe_fail,
    )
    assert res_b["verified"] is False
    assert res_b["health"]["state"] == "pending"

    # Now A's old generation completes successfully with real token usage.
    release_a.set()
    res_a = await task_a
    assert res_a["verified"] is False

    # A's real consumption MUST remain in requests/attempts ledger.
    rows = family.bindings.db.execute(
        "SELECT state, input_tokens, output_tokens FROM attempts ORDER BY rowid"
    ).fetchall()
    assert ("reported", 5, 3) in rows
    # Stale delivery event must NOT be valid_output.
    deliveries = family.bindings.db.execute(
        "SELECT result FROM delivery_events ORDER BY rowid"
    ).fetchall()
    assert all(r[0] != "valid_output" for r in deliveries)
    # Direct real health() query MUST still report pending for B's fresh credentials.
    cur_health = health(
        family.bindings.db,
        service.get_account("acc_1"),
        rotator.get_account_stats("acc_1"),
        True,
    )
    assert cur_health["state"] == "pending"


@pytest.mark.asyncio
async def test_postsave_rebind_or_disable_during_verify_does_not_corrupt(env):
    import asyncio

    from aistudio_api.domain.errors import SessionExpiredError

    family, rt, service, rotator = env
    (service.tmp_path / "acc_2").mkdir()
    (service.tmp_path / "acc_2" / "auth.json").write_text("{}", encoding="utf-8")
    service.accounts["acc_2"] = SimpleNamespace(
        id="acc_2",
        name="Member Two",
        email="member2@example.org",
        auth_user="0",
        tier="Ultra",
        enabled=True,
        group="default",
        notes="",
        cookie_id="ck_2",
        last_used="2026-12-23T00:00:00+00:00",
    )
    rotator.stats["acc_2"] = FakeStats(expired=False)
    expired_calls = []
    rotator.record_session_expired = lambda aid, model=None: expired_calls.append(aid)
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    in_verify = asyncio.Event()
    release = asyncio.Event()

    async def probe_rebind(_fam, _info, _saved):
        in_verify.set()
        await release.wait()
        raise SessionExpiredError("401 after rebind")

    async def ok_email(_cookies, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_cookies, auth_user="0", default=None):
        return "Ultra"

    async def probe_dead(_cookies):
        return False, "signed_out"

    task = asyncio.create_task(
        renew_member_cookies(
            family,
            rt,
            2,
            raw,
            probe_email=ok_email,
            probe_tier=ok_tier,
            verify_probe=probe_rebind,
            probe_session=probe_dead,
        )
    )
    await in_verify.wait()
    family.bindings.pause(1, True)
    family.bindings.bind(1, 2, "acc_2")
    service.accounts["acc_1"].enabled = False
    release.set()
    res = await task
    assert res["verified"] is False
    assert expired_calls == []


@pytest.mark.asyncio
async def test_renew_preserves_other_model_429_cooldown_with_real_rotator(tmp_path, monkeypatch):
    import time

    from aistudio_api.application.account_rotator import AccountRotator
    from aistudio_api.config import settings
    from aistudio_api.domain.errors import QuotaErrorInfo

    monkeypatch.setattr(settings, "persist_rotator", False)
    (tmp_path / "acc_1").mkdir()
    (tmp_path / "acc_1" / "auth.json").write_text("{}", encoding="utf-8")

    service = FakeService.__new__(FakeService)
    service.tmp_path = tmp_path
    service.accounts = {
        "acc_1": SimpleNamespace(
            id="acc_1",
            name="Member One",
            email="member1@example.org",
            auth_user="0",
            tier="Ultra",
            enabled=True,
            group="default",
            notes="",
            cookie_id="ck_init",
            last_used="2026-12-23T00:00:00+00:00",
        )
    }
    service.active = "acc_1"
    service.saved_calls = []
    service.activated = []

    store = SimpleNamespace(
        list_accounts=lambda: list(service.accounts.values()),
        get_account=lambda aid: service.accounts.get(aid),
    )
    rotator = AccountRotator(store)
    rotator.record_rate_limited(
        "acc_1",
        "gemini-4-carbon",
        quota_info=QuotaErrorInfo(
            unit="minute",
            dimension="request",
            retry_after_seconds=300.0,
        ),
    )
    rotator.record_rate_limited(
        "acc_1",
        "gemini-4-carbon",
        quota_info=QuotaErrorInfo(
            unit="minute",
            dimension="request",
            retry_after_seconds=300.0,
        ),
    )
    rotator.record_session_expired("acc_1", model="gemini-4-carbon")
    rotator.record_auth_error("acc_1", model="gemini-4-carbon")
    stats = rotator.get_account_stats("acc_1")
    carbon_entry = stats.get_model_daily("gemini-4-carbon")
    saved_until = carbon_entry.cooldown_until
    saved_rl = carbon_entry.rate_limited
    assert saved_until > time.time() + 200
    assert saved_rl == 2
    assert stats.session_expired is True
    assert stats.auth_errors >= 2

    bindings = Bindings(tmp_path / "family.db")
    try:
        bindings.bind(1, 2, "acc_1")
        bindings.pause(1, False)
        family = SimpleNamespace(bindings=bindings, service=service, key="chan-key")
        rt = SimpleNamespace(rotator=rotator, client=SimpleNamespace(session=object()))
        raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

        async def ok_email(_cookies, auth_user="0"):
            return "member1@example.org"

        async def ok_tier(_cookies, auth_user="0", default=None):
            return "Ultra"

        async def ok_probe(_fam, _info, _saved):
            return True, {"prompt_tokens": 2, "completion_tokens": 1}

        await renew_member_cookies(
            family,
            rt,
            2,
            raw,
            probe_email=ok_email,
            probe_tier=ok_tier,
            verify_probe=ok_probe,
        )
        assert stats.session_expired is False
        assert stats.auth_errors == 0
        assert stats.get_model_daily("gemini-4-carbon").cooldown_until == saved_until
        assert stats.get_model_daily("gemini-4-carbon").rate_limited == saved_rl
        assert rotator.is_account_available("acc_1", "gemini-4-neon") is True
        assert rotator.is_account_available("acc_1", "gemini-4-carbon") is False

        # Explicit clear_cooldown still clears all models (no regression)
        rotator.clear_cooldown("acc_1")
        assert rotator.is_account_available("acc_1", "gemini-4-carbon") is True
    finally:
        bindings.close()


@pytest.mark.asyncio
async def test_verify_probe_ledger_accounting_duration_and_no_double_dispatch(env, monkeypatch):
    import asyncio

    from aistudio_api.domain.errors import AuthError, SessionExpiredError
    from aistudio_api.family.usage import Usage, dispatch

    family, rt, _service, rotator = env
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    async def ok_email(_cookies, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_cookies, auth_user="0", default=None):
        return "Ultra"

    def _clear_ledger():
        with family.bindings.db:
            for tbl in ("delivery_events", "attempt_events", "attempt_estimates", "attempts", "requests"):
                family.bindings.db.execute(f"DELETE FROM {tbl}")

    # 3a: success with text + usage + real elapsed duration
    async def make_route(behavior):
        async def _route(_binding):
            class FakeClient:
                async def prepare_request(self, **_kwargs):
                    if behavior == "prep_fail":
                        raise RuntimeError("prepare failed")
                    return object()

                async def generate_content(self, **_kwargs):
                    if behavior == "ok":
                        await asyncio.sleep(0.06)
                        return SimpleNamespace(
                            text="OK", usage={"prompt_tokens": 3, "completion_tokens": 2}
                        )
                    if behavior == "empty_usage":
                        return SimpleNamespace(
                            text="", usage={"prompt_tokens": 4, "completion_tokens": 2}
                        )
                    if behavior == "double_dispatch":
                        # Simulates transport.py calling record_dispatch(url) on send
                        dispatch("https://alkalimakersuite-pa.clients6.google.com/$rpc/foo/GenerateContent")
                        return SimpleNamespace(
                            text="OK", usage={"prompt_tokens": 2, "completion_tokens": 1}
                        )
                    if behavior == "timeout":
                        raise TimeoutError("slow")
                    if behavior == "401":
                        raise SessionExpiredError("401")
                    if behavior == "403":
                        raise AuthError("403")
                    if behavior == "cancel":
                        raise asyncio.CancelledError
                    raise RuntimeError("unexpected")

            if behavior == "route_fail":
                raise RuntimeError("route failed")
            return SimpleNamespace(client=FakeClient(), ctx=object())

        return _route

    # 3a: ok
    _clear_ledger()
    family.route = await make_route("ok")
    res_ok = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
    assert res_ok["verified"] is True
    atts = family.bindings.db.execute(
        "SELECT state, input_tokens, output_tokens, ended_ns - started_ns FROM attempts"
    ).fetchall()
    assert len(atts) == 1
    assert atts[0][:3] == ("reported", 3, 2)
    assert atts[0][3] >= 40_000_000
    assert family.bindings.db.execute("SELECT result FROM delivery_events").fetchone() == ("valid_output",)

    # 3b: empty text with usage -> still recorded as 1 reported attempt, verified=False
    _clear_ledger()
    family.route = await make_route("empty_usage")
    res_empty = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
    assert res_empty["verified"] is False
    atts = family.bindings.db.execute(
        "SELECT state, input_tokens, output_tokens FROM attempts"
    ).fetchall()
    assert atts == [("reported", 4, 2)]
    assert family.bindings.db.execute("SELECT result FROM delivery_events").fetchone() == ("unconfirmed",)

    # 3c: timeout, 401, 403 -> 1 unknown attempt, closed request, no pending
    async def probe_alive(_c):
        return True, "ok"

    for case in ("timeout", "401", "403"):
        _clear_ledger()
        family.route = await make_route(case)
        res = await renew_slot_cookies(
            family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, probe_session=probe_alive
        )
        assert res["verified"] is False
        assert family.bindings.db.execute("SELECT state FROM attempts").fetchall() == [("unknown",)]
        assert family.bindings.db.execute("SELECT state FROM requests").fetchall() == [("closed",)]

    # 3c: CancelledError -> 1 unknown attempt, closed request, re-raised
    _clear_ledger()
    family.route = await make_route("cancel")
    with pytest.raises(asyncio.CancelledError):
        await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
    assert family.bindings.db.execute("SELECT state FROM attempts").fetchall() == [("unknown",)]
    assert family.bindings.db.execute("SELECT state FROM requests").fetchall() == [("closed",)]

    # 3d: route_fail / prep_fail -> 0 attempts
    for case in ("route_fail", "prep_fail"):
        _clear_ledger()
        family.route = await make_route(case)
        res = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
        assert res["verified"] is False
        assert family.bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 0

    # 3e: ledger write failure -> fail-closed (0 upstream calls)
    _clear_ledger()
    gen_called = 0

    async def counted_route(_binding):
        class CountClient:
            async def prepare_request(self, **_kwargs):
                return object()

            async def generate_content(self, **_kwargs):
                nonlocal gen_called
                gen_called += 1
                return SimpleNamespace(text="OK", usage={"prompt_tokens": 1, "completion_tokens": 1})

        return SimpleNamespace(client=CountClient(), ctx=object())

    family.route = counted_route
    monkeypatch.setattr(Usage, "write", lambda self, sql, *args: False)
    res_fail_closed = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier
    )
    assert res_fail_closed["ok"] is True
    assert res_fail_closed["verified"] is False
    assert gen_called == 0
    monkeypatch.undo()

    # 3f: transport auto-dispatch hook must NOT double-count attempt
    _clear_ledger()
    family.route = await make_route("double_dispatch")
    res_single = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier
    )
    assert res_single["verified"] is True
    assert family.bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 1

    # 3g: Flash Lite cooldown skips verify; other model cooldown does NOT skip
    class CooldownStats:
        def __init__(self, cooled):
            self.session_expired = False
            self.cooled = set(cooled)

        def get_cooldown_remaining(self, model):
            return 120.0 if model in self.cooled else 0.0

    _clear_ledger()
    rotator.stats["acc_1"] = CooldownStats({"gemini-3.5-flash-lite"})
    family.route = await make_route("ok")
    res_cool = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
    assert res_cool["verified"] is False
    assert "冷却" in res_cool["verify_note"]
    assert res_cool["health"]["state"] == "pending"
    assert family.bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 0

    _clear_ledger()
    rotator.stats["acc_1"] = CooldownStats({"gemini-4-carbon"})
    res_other_cool = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier
    )
    assert res_other_cool["verified"] is True
    assert res_other_cool["health"]["state"] == "ok"
    assert family.bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 1


@pytest.mark.asyncio
async def test_budget_exhaustion_skips_verify_and_route_forwards_budget_ms(env, monkeypatch):
    family, rt, _service, _rotator = env
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    now = [0.0]

    def fake_clock():
        return now[0]

    async def slow_email(_cookies, auth_user="0"):
        now[0] += 5.5
        return "member1@example.org"

    async def slow_tier(_cookies, auth_user="0", default=None):
        now[0] += 1.0
        return "Ultra"

    probe_called = 0

    async def should_not_run(_fam, _info, _saved):
        nonlocal probe_called
        probe_called += 1
        return True, {"prompt_tokens": 1, "completion_tokens": 1}

    # Total budget 8.0s, email+tier spent 6.5s, remaining 1.5s < MIN_VERIFY_BUDGET (3.0s)
    res = await renew_member_cookies(
        family,
        rt,
        2,
        raw,
        probe_email=slow_email,
        probe_tier=slow_tier,
        verify_probe=should_not_run,
        budget_seconds=8.0,
        clock=fake_clock,
    )
    assert res["ok"] is True
    assert res["verified"] is False
    assert "待验证" in res["verify_note"]
    assert probe_called == 0

    # Route forwards clamped budget_ms -> budget_seconds
    seen_budgets = []
    monkeypatch.setattr(app.state, "family", family, raising=False)
    monkeypatch.setattr(routes_family, "runtime_state", rt)

    async def fake_renew(fam, rts, member, raw_text, *, budget_seconds=None):
        seen_budgets.append(("member", budget_seconds))
        return {"ok": True, "cookie_count": 1, "verified": False, "verify_note": "待验证", "health": {"state": "pending", "cooldowns": {}}}

    monkeypatch.setattr(routes_family, "renew_member_cookies", fake_renew)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 12345)),
        base_url="http://test",
    ) as c:
        ok = await c.post(
            "/api/family/me/cookies",
            headers={"x-family-member": "2", "x-goog-api-key": "chan-key"},
            json={"cookies": "SID=mock1", "budget_ms": 8000},
        )
        assert ok.status_code == 200
        bad = await c.post(
            "/api/family/me/cookies",
            headers={"x-family-member": "2", "x-goog-api-key": "chan-key"},
            json={"cookies": "SID=mock1", "budget_ms": 999999},
        )
        assert bad.status_code == 400
    assert seen_budgets == [("member", 8.0)]


def _make_real_client_route(service, account_id, binding, *, transport_post, monkeypatch, on_sign=None, use_real_transport=True):
    from aistudio_api.family.sessions import Route
    from aistudio_api.infrastructure.gateway.client import AIStudioClient
    from aistudio_api.infrastructure.gateway.session import SessionContext
    from aistudio_api.infrastructure.gateway.transport import HTTPStreamTransport

    acc = service.get_account(account_id)
    auth_file = service.get_account_auth_path(account_id)
    client = AIStudioClient()
    transport = HTTPStreamTransport(use_ipc=False)
    client.session._transport = transport
    if use_real_transport:
        class FakeHttpxClient:
            is_closed = False

            async def post(self, url, headers=None, content=None):
                return await transport_post(url, headers=headers, content=content)

        async def fake_get_client():
            return FakeHttpxClient()

        async def fake_release(_c):
            return None

        monkeypatch.setattr(transport, "_get_client", fake_get_client)
        monkeypatch.setattr(transport, "_acquire_inflight", lambda _c: None)
        monkeypatch.setattr(transport, "_release_inflight", fake_release)
    else:
        monkeypatch.setattr(transport, "send_request", transport_post)

    async def fake_snapshot(*_args, **_kwargs):
        if on_sign is not None:
            await on_sign()
        return "mock_proof"

    monkeypatch.setattr(client.session, "generate_snapshot", fake_snapshot)
    ctx = SessionContext(
        auth_user=acc.auth_user or "0",
        auth_file=str(auth_file),
        tier="Ultra",
        cookies={"SID": "mock1", "SAPISID": "mock_sapisid"},
        cookie_id=acc.cookie_id or "",
    )
    client.session.set_ready_context(ctx)
    return Route(binding=binding, client=client, ctx=ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize("mutation", ["pause", "disable", "rebind", "cooldown", "replace_cookie"])
async def test_p1_1_post_prepare_guard_blocks_dispatch(env, monkeypatch, mutation):
    from aistudio_api.api.state import runtime_state as app_runtime_state
    from aistudio_api.application.account_rotator import AccountRotator
    from aistudio_api.config import settings
    from aistudio_api.domain.errors import QuotaErrorInfo

    monkeypatch.setattr(settings, "persist_rotator", False)
    family, rt, service, _old_rot = env
    rt.account_service = service
    monkeypatch.setattr(app_runtime_state, "account_service", service)
    (service.tmp_path / "acc_2").mkdir(exist_ok=True)
    (service.tmp_path / "acc_2" / "auth.json").write_text("{}", encoding="utf-8")
    service.accounts["acc_2"] = SimpleNamespace(
        id="acc_2",
        name="Member Two",
        email="member2@example.org",
        auth_user="0",
        tier="Ultra",
        enabled=True,
        group="default",
        notes="",
        cookie_id="ck_2",
        last_used="2026-12-23T00:00:00+00:00",
    )
    store = SimpleNamespace(
        list_accounts=lambda: list(service.accounts.values()),
        get_account=lambda aid: service.accounts.get(aid),
    )
    rotator = AccountRotator(store)
    rt.rotator = rotator

    sent = []

    async def transport_post(url, headers=None, content=None):
        sent.append(url)
        return httpx.Response(200, content=b'[[[[["OK"]],1]]]')

    async def mutate_during_sign():
        if mutation == "pause":
            family.bindings.pause(1, True)
        elif mutation == "disable":
            service.accounts["acc_1"].enabled = False
        elif mutation == "rebind":
            family.bindings.pause(1, True)
            family.bindings.bind(1, 2, "acc_2")
            family.bindings.pause(1, False)
        elif mutation == "cooldown":
            rotator.record_rate_limited(
                "acc_1",
                "gemini-3.5-flash-lite",
                quota_info=QuotaErrorInfo(
                    unit="minute", dimension="request", retry_after_seconds=300.0
                ),
            )
        elif mutation == "replace_cookie":
            service.accounts["acc_1"].cookie_id = "ck_newer"

    async def fake_route(binding):
        return _make_real_client_route(
            service,
            binding.account,
            binding,
            transport_post=transport_post,
            monkeypatch=monkeypatch,
            on_sign=mutate_during_sign,
        )

    family.route = fake_route
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}, {"name": "SAPISID", "value": "mock_sapisid", "domain": ".google.com"}])

    async def ok_email(_c, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_c, auth_user="0", default=None):
        return "Ultra"

    res = await renew_member_cookies(
        family, rt, 2, raw, probe_email=ok_email, probe_tier=ok_tier
    )
    assert res["verified"] is False
    assert sent == []
    assert family.bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 0


@pytest.mark.asyncio
async def test_p1_1_real_client_normal_and_admin_paused_verify(env, monkeypatch):
    from aistudio_api.api.state import runtime_state as app_runtime_state
    from aistudio_api.domain.models import Candidate, ModelOutput
    from aistudio_api.infrastructure.gateway import client as client_mod

    family, rt, service, _rotator = env
    rt.account_service = service
    monkeypatch.setattr(app_runtime_state, "account_service", service)
    monkeypatch.setattr(
        client_mod,
        "parse_text_output",
        lambda _raw: ModelOutput(
            candidates=[Candidate(text="OK", finish_reason=1)],
            usage={"prompt_tokens": 3, "completion_tokens": 2},
        ),
    )

    sent = []

    async def ok_post(url, headers=None, content=None):
        sent.append(url)
        return httpx.Response(200, content=b'["ok"]')

    async def fake_route(binding):
        return _make_real_client_route(
            service, binding.account, binding, transport_post=ok_post, monkeypatch=monkeypatch
        )

    family.route = fake_route
    raw = json.dumps(
        [
            {"name": "SID", "value": "mock1", "domain": ".google.com"},
            {"name": "SAPISID", "value": "mock_sapisid", "domain": ".google.com"},
        ]
    )

    async def ok_email(_c, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_c, auth_user="0", default=None):
        return "Ultra"

    # Normal member renewal via real client -> 1 send, verified ok
    res_member = await renew_member_cookies(
        family, rt, 2, raw, probe_email=ok_email, probe_tier=ok_tier
    )
    assert res_member["verified"] is True
    assert res_member["health"]["state"] == "ok"
    assert len(sent) == 1

    # Admin renewal on a paused slot -> still allowed, 1 send, paused state preserved
    family.bindings.pause(1, True)
    sent.clear()
    res_admin = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier
    )
    assert res_admin["verified"] is True
    assert res_admin["health"]["state"] == "ok"
    assert len(sent) == 1
    assert family.bindings.db.execute("SELECT paused FROM slots WHERE id=1").fetchone()[0] == 1


@pytest.mark.asyncio
async def test_p1_2_no_attempt_recorded_before_actual_send(env, monkeypatch):
    from aistudio_api.api.state import runtime_state as app_runtime_state
    from aistudio_api.family.usage import Usage
    from aistudio_api.infrastructure.gateway import transport as transport_mod

    family, rt, service, _rotator = env
    rt.account_service = service
    monkeypatch.setattr(app_runtime_state, "account_service", service)
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}, {"name": "SAPISID", "value": "mock_sapisid", "domain": ".google.com"}])

    async def ok_email(_c, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_c, auth_user="0", default=None):
        return "Ultra"

    def _clear():
        with family.bindings.db:
            for tbl in ("delivery_events", "attempt_events", "attempt_estimates", "attempts", "requests"):
                family.bindings.db.execute(f"DELETE FROM {tbl}")

    # Scenario A: budget exhausted during prepare_request -> 0 generate calls, 0 attempts, no unawaited warning
    now = [0.0]
    gen_calls = 0

    async def route_prep_exhausts(_binding):
        class PrepExhaustClient:
            async def prepare_request(self, **_kwargs):
                now[0] = 25.0
                return object()

            async def generate_content(self, **_kwargs):
                nonlocal gen_calls
                gen_calls += 1
                return SimpleNamespace(text="OK", usage={"prompt_tokens": 1, "completion_tokens": 1})

        return SimpleNamespace(client=PrepExhaustClient(), ctx=object())

    _clear()
    family.route = route_prep_exhausts
    res_a = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, budget_seconds=24.0, clock=lambda: now[0]
    )
    assert res_a["verified"] is False
    assert gen_calls == 0
    assert family.bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 0

    # Scenario B: real transport fails while building Authorization header (before send) -> 0 attempts
    sent = []

    async def fail_auth_hdr(*_args, **_kwargs):
        raise RuntimeError("auth header boom")

    async def never_post(url, headers=None, content=None):
        sent.append(url)
        return httpx.Response(200, content=b"")

    with monkeypatch.context() as mp:
        mp.setattr(transport_mod, "_ensure_authorization_header", fail_auth_hdr)

        async def real_route(binding):
            return _make_real_client_route(
                service, binding.account, binding, transport_post=never_post, monkeypatch=mp
            )

        _clear()
        family.route = real_route
        res_b = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
        assert res_b["verified"] is False
        assert sent == []
        assert family.bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 0
        reqs = family.bindings.db.execute("SELECT state FROM requests").fetchall()
        assert all(r[0] == "not_sent" for r in reqs)

    # Scenario C: ledger write fails before send -> fail-closed (0 post calls)
    _clear()
    post_calls = []

    async def counted_post(url, headers=None, content=None):
        post_calls.append(url)
        return httpx.Response(500, content=b"upstream err")

    with monkeypatch.context() as mp:
        mp.setattr(Usage, "write", lambda self, sql, *args: False)

        async def real_route_c(binding):
            return _make_real_client_route(
                service, binding.account, binding, transport_post=counted_post, monkeypatch=mp
            )

        family.route = real_route_c
        res_c1 = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
        assert res_c1["verified"] is False
        assert post_calls == []

    # Scenario C2: real send raises error (sent without receipt) -> 1 post call, 1 unknown attempt, no pending
    _clear()

    async def err_post(url, headers=None, content=None):
        post_calls.append(url)
        raise httpx.ReadTimeout("no receipt")

    with monkeypatch.context() as mp:
        async def real_route_c2(binding):
            return _make_real_client_route(
                service, binding.account, binding, transport_post=err_post, monkeypatch=mp
            )

        family.route = real_route_c2
        res_c2 = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
        assert res_c2["verified"] is False
        assert len(post_calls) == 1
        assert family.bindings.db.execute("SELECT state FROM attempts").fetchall() == [("unknown",)]

    # Scenario C3: real send succeeds with text + usage -> 1 post call, 1 reported attempt, no pending
    from aistudio_api.domain.models import Candidate, ModelOutput
    from aistudio_api.infrastructure.gateway import client as client_mod

    _clear()
    post_calls.clear()

    async def ok_post(url, headers=None, content=None):
        post_calls.append(url)
        return httpx.Response(200, content=b'["ok"]')

    with monkeypatch.context() as mp:
        mp.setattr(
            client_mod,
            "parse_text_output",
            lambda _raw: ModelOutput(
                candidates=[Candidate(text="OK", finish_reason=1)],
                usage={"prompt_tokens": 3, "completion_tokens": 2},
            ),
        )

        async def real_route_c3(binding):
            return _make_real_client_route(
                service, binding.account, binding, transport_post=ok_post, monkeypatch=mp
            )

        family.route = real_route_c3
        res_c3 = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
        assert res_c3["verified"] is True
        assert res_c3["health"]["state"] == "ok"
        assert len(post_calls) == 1
        assert family.bindings.db.execute(
            "SELECT state, input_tokens, output_tokens FROM attempts"
        ).fetchall() == [("reported", 3, 2)]
        assert family.bindings.db.execute(
            "SELECT count(*) FROM attempts WHERE state='pending'"
        ).fetchone()[0] == 0


@pytest.mark.asyncio
async def test_p2_1_real_finish_reason_output_kind_and_partial_usage(env):
    from aistudio_api.domain.models import Candidate, ModelOutput
    from aistudio_api.family.admin import health

    family, rt, service, rotator = env
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    async def ok_email(_c, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_c, auth_user="0", default=None):
        return "Ultra"

    def _clear():
        with family.bindings.db:
            for tbl in ("delivery_events", "attempt_events", "attempt_estimates", "attempts", "requests"):
                family.bindings.db.execute(f"DELETE FROM {tbl}")

    # Case 1: finish_reason=19, thinking-only, full usage with cache & reasoning details
    async def route_thinking(_binding):
        class ThinkClient:
            async def prepare_request(self, **_kwargs):
                return object()

            async def generate_content(self, **_kwargs):
                return ModelOutput(
                    candidates=[Candidate(text="", thinking="chain", finish_reason=19)],
                    usage={
                        "prompt_tokens": 4,
                        "completion_tokens": 2,
                        "cached_tokens": 2,
                        "completion_tokens_details": {"reasoning_tokens": 2},
                    },
                )

        return SimpleNamespace(client=ThinkClient(), ctx=object())

    _clear()
    family.route = route_thinking
    res1 = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
    assert res1["verified"] is False
    assert family.bindings.db.execute(
        "SELECT state, input_tokens, output_tokens, cached_tokens, thinking_tokens FROM attempts"
    ).fetchall() == [("reported", 4, 2, 2, 2)]
    assert family.bindings.db.execute(
        "SELECT finish_code, output_kind FROM attempt_events"
    ).fetchall() == [(19, "thinking_only")]
    assert family.bindings.db.execute("SELECT result FROM delivery_events").fetchone() == ("unconfirmed",)
    assert health(family.bindings.db, service.get_account("acc_1"), rotator.get_account_stats("acc_1"), True)["state"] == "pending"

    # Case 2: partial usage (only prompt_tokens known) preserved as unknown
    async def route_partial(_binding):
        class PartialClient:
            async def prepare_request(self, **_kwargs):
                return object()

            async def generate_content(self, **_kwargs):
                return ModelOutput(
                    candidates=[Candidate(text="", thinking="", finish_reason=None)],
                    usage={"prompt_tokens": 4},
                )

        return SimpleNamespace(client=PartialClient(), ctx=object())

    _clear()
    family.route = route_partial
    res2 = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
    assert res2["verified"] is False
    assert family.bindings.db.execute(
        "SELECT state, input_tokens, output_tokens FROM attempts"
    ).fetchall() == [("unknown", 4, None)]
    assert family.bindings.db.execute(
        "SELECT finish_code, output_kind FROM attempt_events"
    ).fetchall() == [(None, "empty")]


@pytest.mark.asyncio
async def test_p2_2_verify_probe_429_sets_model_cooldown_without_retry(env, monkeypatch):
    from aistudio_api.api.state import runtime_state as app_runtime_state
    from aistudio_api.application.account_rotator import AccountRotator
    from aistudio_api.config import settings

    monkeypatch.setattr(settings, "persist_rotator", False)
    family, rt, service, _old_rot = env
    rt.account_service = service
    monkeypatch.setattr(app_runtime_state, "account_service", service)
    store = SimpleNamespace(
        list_accounts=lambda: list(service.accounts.values()),
        get_account=lambda aid: service.accounts.get(aid),
    )
    rotator = AccountRotator(store)
    rt.rotator = rotator

    sent = []

    async def post_429(url, headers=None, content=None):
        sent.append(url)
        return httpx.Response(
            429,
            content=b'{"error":{"code":429,"message":"Quota exceeded. Please retry in 300s."}}',
        )

    async def real_route(binding):
        return _make_real_client_route(
            service, binding.account, binding, transport_post=post_429, monkeypatch=monkeypatch
        )

    family.route = real_route
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}, {"name": "SAPISID", "value": "mock_sapisid", "domain": ".google.com"}])

    async def ok_email(_c, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_c, auth_user="0", default=None):
        return "Ultra"

    res1 = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
    assert res1["verified"] is False
    assert len(sent) == 1
    assert rotator.get_account_stats("acc_1").get_cooldown_remaining("gemini-3.5-flash-lite") > 200
    assert rotator.is_account_available("acc_1", "gemini-4-carbon") is True
    assert family.bindings.db.execute("SELECT state FROM attempts").fetchall() == [("unknown",)]

    # Second renewal skips verify because Flash Lite is cooling down
    res2 = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
    assert res2["verified"] is False
    assert "冷却" in res2["verify_note"]
    assert len(sent) == 1


@pytest.mark.asyncio
async def test_p2_3_route_vs_ledger_error_and_activate_failures(env):
    import asyncio

    from fastapi import HTTPException

    family, rt, service, _rotator = env
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    async def ok_email(_c, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_c, auth_user="0", default=None):
        return "Ultra"

    # Case 1: family.route raises HTTPException(503) -> must NOT blame ledger
    async def broken_route(_binding):
        raise HTTPException(503, "绑定账号未就绪，请联系管理员")

    family.route = broken_route
    res_route = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
    assert res_route["ok"] is True
    assert res_route["verified"] is False
    assert "账本" not in res_route["verify_note"]
    assert "未就绪" in res_route["verify_note"] or "路由" in res_route["verify_note"]
    assert family.bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 0

    # Case 2: activate_account raises after save -> honest saved + activated=False + pending
    async def boom_activate(_aid, _session):
        raise RuntimeError("activate failed")

    service.activate_account = boom_activate
    res_act_err = await renew_slot_cookies(family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier)
    assert res_act_err["ok"] is True
    assert res_act_err["activated"] is False
    assert res_act_err["verified"] is False
    assert "激活" in res_act_err["verify_note"]

    # Case 3: activate_account times out within budget
    now = [0.0]

    async def slow_activate(_aid, _session):
        now[0] += 5.0
        await asyncio.sleep(5.0)

    service.activate_account = slow_activate
    res_act_timeout = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, budget_seconds=2.0, clock=lambda: now[0]
    )
    assert res_act_timeout["ok"] is True
    assert res_act_timeout["activated"] is False
    assert res_act_timeout["verified"] is False
    assert "激活" in res_act_timeout["verify_note"]


@pytest.mark.asyncio
async def test_1115_low_budget_below_3s_skips_before_initial_dispatch(env, monkeypatch):
    """Item 2: remaining budget between 0 and MIN_VERIFY_BUDGET_SECONDS after prepare skips dispatch."""
    from aistudio_api.api.state import runtime_state as app_runtime_state

    family, rt, service, _rotator = env
    rt.account_service = service
    monkeypatch.setattr(app_runtime_state, "account_service", service)
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    async def ok_email(_c, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_c, auth_user="0", default=None):
        return "Ultra"

    # Case A: _default_verify_probe path where prepare consumes budget down to 1.5s remaining
    now = [0.0]
    gen_calls = 0

    async def route_prep_slow(_binding):
        class SlowPrepClient:
            async def prepare_request(self, **_kwargs):
                now[0] = 22.5
                return object()

            async def generate_content(self, **_kwargs):
                nonlocal gen_calls
                gen_calls += 1
                return SimpleNamespace(text="OK", usage={"prompt_tokens": 1, "completion_tokens": 1})

        return SimpleNamespace(client=SlowPrepClient(), ctx=object())

    family.route = route_prep_slow
    res_a = await renew_slot_cookies(
        family,
        rt,
        1,
        raw,
        probe_email=ok_email,
        probe_tier=ok_tier,
        budget_seconds=24.0,
        clock=lambda: now[0],
    )
    assert res_a["ok"] is True
    assert res_a["verified"] is False
    assert "时间不足" in res_a["verify_note"]
    assert gen_calls == 0
    assert family.bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 0

    # Case B: custom verify_probe path where email probe leaves only 1.5s remaining before dispatch
    now[0] = 0.0
    probe_calls = 0

    async def slow_email(_c, auth_user="0"):
        now[0] = 22.5
        return "member1@example.org"

    async def fake_probe(*_args):
        nonlocal probe_calls
        probe_calls += 1
        return True, {"prompt_tokens": 1, "completion_tokens": 1}

    res_b = await renew_slot_cookies(
        family,
        rt,
        1,
        raw,
        probe_email=slow_email,
        probe_tier=ok_tier,
        verify_probe=fake_probe,
        budget_seconds=24.0,
        clock=lambda: now[0],
    )
    assert res_b["ok"] is True
    assert res_b["verified"] is False
    assert "时间不足" in res_b["verify_note"]
    assert probe_calls == 0
    assert family.bindings.db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 0


@pytest.mark.asyncio
async def test_1115_http_transport_propagates_ledger_and_skip_errors(env, monkeypatch):
    """Item 3: HTTP transport path must not wrap UsageLedgerError or _VerifySkipped into TransportError."""
    from aistudio_api.api.state import runtime_state as app_runtime_state
    from aistudio_api.infrastructure.gateway import transport as transport_mod

    family, rt, service, _rotator = env
    rt.account_service = service
    monkeypatch.setattr(app_runtime_state, "account_service", service)
    raw = json.dumps(
        [
            {"name": "SID", "value": "mock1", "domain": ".google.com"},
            {"name": "SAPISID", "value": "mock_sapisid", "domain": ".google.com"},
        ]
    )

    async def ok_email(_c, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_c, auth_user="0", default=None):
        return "Ultra"

    sent = []

    async def transport_post(url, headers=None, content=None):
        sent.append(url)
        return httpx.Response(200, content=b'["ok"]')

    # Subcase A: BEFORE INSERT ON attempts trigger rejects write -> UsageLedgerError propagates, not "上游波动"
    family.bindings.db.execute(
        """CREATE TRIGGER reject_attempts BEFORE INSERT ON attempts
        BEGIN SELECT RAISE(ABORT, 'ledger blocked'); END"""
    )
    family.bindings.db.commit()

    created_transports = []

    async def real_route_a(binding):
        route = _make_real_client_route(
            service, binding.account, binding, transport_post=transport_post, monkeypatch=monkeypatch
        )
        created_transports.append(route.client.session._transport)
        return route

    family.route = real_route_a
    res_ledger = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier
    )
    assert res_ledger["ok"] is True
    assert res_ledger["verified"] is False
    assert "账本" in res_ledger["verify_note"]
    assert "上游波动" not in res_ledger["verify_note"]
    assert sent == []
    assert all(sum(t._inflight.values()) == 0 for t in created_transports)

    # Drop trigger and test Subcase B: _VerifySkipped raised right before HTTP send
    family.bindings.db.execute("DROP TRIGGER reject_attempts")
    family.bindings.db.commit()
    created_transports.clear()

    async def pause_during_sign():
        family.bindings.pause(1, True)

    async def real_route_b(binding):
        route = _make_real_client_route(
            service,
            binding.account,
            binding,
            transport_post=transport_post,
            monkeypatch=monkeypatch,
            on_sign=pause_during_sign,
        )
        created_transports.append(route.client.session._transport)
        return route

    family.route = real_route_b
    res_skip = await renew_member_cookies(
        family, rt, 2, raw, probe_email=ok_email, probe_tier=ok_tier
    )
    assert res_skip["ok"] is True
    assert res_skip["verified"] is False
    assert "跳过" in res_skip["verify_note"]
    assert "上游波动" not in res_skip["verify_note"]
    assert sent == []
    assert all(sum(t._inflight.values()) == 0 for t in created_transports)
    family.bindings.pause(1, False)
    # Direct transport check to ensure UsageLedgerError is NOT wrapped into TransportError
    from aistudio_api.family.usage import Usage, UsageLedgerError, current_usage
    from aistudio_api.infrastructure.gateway.session import GENERATE_CONTENT_URL

    t = transport_mod.HTTPStreamTransport(use_ipc=False)
    fake_client = SimpleNamespace(
        post=transport_post, is_closed=False, aclose=lambda: None
    )

    async def fake_get_client():
        return fake_client

    monkeypatch.setattr(t, "_get_client", fake_get_client)

    def raise_ledger():
        raise UsageLedgerError(503, "ledger down")

    with family.bindings.acquire(2) as b:
        u = Usage(family.bindings.db, b.version, before_dispatch=raise_ledger)
        u.start("gemini-3.5-flash-lite", False, False)
        u.round = 1
        tok = current_usage.set(u)
        try:
            with pytest.raises(UsageLedgerError):
                await t.send_request(
                    url=GENERATE_CONTENT_URL,
                    headers={},
                    body="[]",
                    cookies={"SID": "mock"},
                    auth_user="0",
                )
        finally:
            current_usage.reset(tok)
            u.close()
    assert t._inflight.get(id(fake_client), 0) == 0


@pytest.mark.asyncio
async def test_1115_delivery_events_write_failure_is_honest(env):
    """Item 4: if delivery_events insert fails after probe success, keep usage, do not lie verified=True."""
    family, rt, _service, _rotator = env
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    async def ok_email(_c, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_c, auth_user="0", default=None):
        return "Ultra"

    family.bindings.db.execute(
        """CREATE TRIGGER fail_delivery BEFORE INSERT ON delivery_events
        BEGIN SELECT RAISE(ABORT, 'disk full'); END"""
    )
    family.bindings.db.commit()

    calls = 0

    async def ok_probe(*_args):
        nonlocal calls
        calls += 1
        return True, {"prompt_tokens": 5, "completion_tokens": 2}

    res = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, verify_probe=ok_probe
    )
    assert res["ok"] is True
    assert calls == 1
    assert family.bindings.db.execute(
        "SELECT state, input_tokens, output_tokens FROM attempts"
    ).fetchall() == [("reported", 5, 2)]
    assert res["verified"] is False
    assert res["health"]["state"] == "pending"
    assert "写入失败" in res["verify_note"] or "待验证" in res["verify_note"]
    assert "状态已转为登录正常" not in res["verify_note"]


@pytest.mark.asyncio
async def test_1115_activate_account_returning_none_is_distinguished(env):
    """Item 5: activate_account returning None marks activated=False, activation_status=empty, skips verify."""
    import asyncio

    family, rt, service, _rotator = env
    raw = json.dumps([{"name": "SID", "value": "mock1", "domain": ".google.com"}])

    async def ok_email(_c, auth_user="0"):
        return "member1@example.org"

    async def ok_tier(_c, auth_user="0", default=None):
        return "Ultra"

    probe_calls = 0

    async def ok_probe(*_args):
        nonlocal probe_calls
        probe_calls += 1
        return True, {"prompt_tokens": 1, "completion_tokens": 1}

    # Case 1: not_needed (no active client session)
    rt.client = None
    res_noneed = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, verify_probe=ok_probe
    )
    assert res_noneed["activated"] is True
    assert res_noneed["activation_status"] == "not_needed"
    assert res_noneed["verified"] is True
    assert probe_calls == 1

    # Restore active client session pointing to acc_1
    rt.client = SimpleNamespace(session=object())
    service.get_active_account = lambda: service.accounts["acc_1"]

    # Case 2: activate_account returns None -> empty, activated=False, skip verify
    probe_calls = 0

    async def none_activate(_aid, _session):
        return None

    service.activate_account = none_activate
    res_empty = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, verify_probe=ok_probe
    )
    assert res_empty["ok"] is True
    assert res_empty["activated"] is False
    assert res_empty["activation_status"] == "empty"
    assert res_empty["verified"] is False
    assert "未返回激活结果" in res_empty["verify_note"]
    assert probe_calls == 0

    # Case 3: activate_account returns meta -> ok, verified=True
    async def ok_activate(aid, _session):
        return service.accounts[aid]

    service.activate_account = ok_activate
    res_ok = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, verify_probe=ok_probe
    )
    assert res_ok["activated"] is True
    assert res_ok["activation_status"] == "ok"
    assert res_ok["verified"] is True
    assert probe_calls == 1

    # Case 4: activate_account raises -> error
    async def err_activate(_aid, _session):
        raise RuntimeError("boom")

    service.activate_account = err_activate
    res_err = await renew_slot_cookies(
        family, rt, 1, raw, probe_email=ok_email, probe_tier=ok_tier, verify_probe=ok_probe
    )
    assert res_err["activated"] is False
    assert res_err["activation_status"] == "error"

    # Case 5: activate_account times out -> timeout
    async def slow_activate(_aid, _session):
        await asyncio.sleep(5.0)

    service.activate_account = slow_activate
    res_to = await renew_slot_cookies(
        family,
        rt,
        1,
        raw,
        probe_email=ok_email,
        probe_tier=ok_tier,
        verify_probe=ok_probe,
        budget_seconds=0.05,
    )
    assert res_to["activated"] is False
    assert res_to["activation_status"] == "timeout"
