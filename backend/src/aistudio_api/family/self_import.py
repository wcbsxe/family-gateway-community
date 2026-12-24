"""Restricted member self-service renewal for an existing bound Google account."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import secrets
from typing import Any

from aistudio_api.domain.errors import SessionExpiredError

from .admin import health, ready
from .bindings import Binding
from .usage import Usage

log = logging.getLogger("aistudio.family.self_import")

MAX_COOKIES_TEXT_CHARS = 256 * 1024
VERIFY_MODEL = "gemini-3.5-flash-lite"
VERIFY_TIMEOUT_SECONDS = 12.0


class SelfImportError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _single_bundle_cookie_text(raw_text: str) -> str:
    stripped = raw_text.strip()
    if not stripped.startswith(("{", "[")):
        return stripped
    try:
        data = json.loads(stripped)
    except (TypeError, ValueError):
        return stripped

    if isinstance(data, list):
        if data and isinstance(data[0], dict) and "name" in data[0] and "value" in data[0]:
            return stripped
        if data and all(isinstance(item, dict) and "cookies" in item for item in data):
            if len(data) != 1:
                raise SelfImportError(
                    400, "仅支持上传单个账号的 Cookies，请勿批量导入多个账号"
                )
            raw_c = data[0].get("cookies")
            if isinstance(raw_c, str):
                return raw_c
            return json.dumps(raw_c)
        return stripped

    if isinstance(data, dict):
        raw_list = data.get("accounts") or data.get("profiles")
        if isinstance(raw_list, list):
            items = [
                item for item in raw_list if isinstance(item, dict) and item.get("cookies")
            ]
            if len(items) != 1:
                raise SelfImportError(
                    400, "仅支持上传单个账号的 Cookies，请勿批量导入多个账号"
                )
            raw_c = items[0].get("cookies")
            return raw_c if isinstance(raw_c, str) else json.dumps(raw_c)
        if "cookies" in data and data["cookies"] is not None:
            raw_c = data["cookies"]
            return raw_c if isinstance(raw_c, str) else json.dumps(raw_c)
    return stripped


def extract_single_cookie_input(raw_text: str) -> dict[str, object]:
    if not isinstance(raw_text, str):
        raise SelfImportError(400, "凭据内容格式无效")
    stripped = raw_text.strip()
    if not stripped or len(stripped) > MAX_COOKIES_TEXT_CHARS:
        raise SelfImportError(400, "凭据内容为空或超出 256KB 限制")

    cookie_text = _single_bundle_cookie_text(stripped)
    from aistudio_api.infrastructure.account.cookie_parser import parse_cookie_string

    storage_state = parse_cookie_string(cookie_text)
    cookies = storage_state.get("cookies") if isinstance(storage_state, dict) else None
    if not isinstance(cookies, list) or not cookies:
        raise SelfImportError(400, "未解析到有效的 Cookie 条目，请检查导出格式")
    return storage_state


def _member_binding(bindings: Any, member: int):
    row = bindings.db.execute(
        """SELECT b.slot, b.version, b.account, s.paused, b.member
        FROM bindings b JOIN slots s ON s.id = b.slot
        WHERE b.member = ? AND b.ended_ns IS NULL""",
        (member,),
    ).fetchone()
    if row is None:
        return None
    slot, version, account_id, paused, bound_member = row
    return (
        int(slot),
        int(version),
        str(account_id),
        bool(paused),
        slot in bindings.draining,
        int(bound_member),
    )


def _slot_binding(bindings: Any, slot: int):
    row = bindings.db.execute(
        """SELECT b.slot, b.version, b.account, s.paused, b.member
        FROM bindings b JOIN slots s ON s.id = b.slot
        WHERE b.slot = ? AND b.ended_ns IS NULL""",
        (slot,),
    ).fetchone()
    if row is None:
        return None
    bound_slot, version, account_id, paused, bound_member = row
    return (
        int(bound_slot),
        int(version),
        str(account_id),
        bool(paused),
        bound_slot in bindings.draining,
        int(bound_member),
    )


async def _default_verify_probe(
    family: Any,
    binding_info: tuple[int, int, str, int],
    saved: Any,
) -> tuple[bool, dict[str, int] | None]:
    route_fn = getattr(family, "route", None)
    if not callable(route_fn):
        raise RuntimeError("verify unavailable")
    slot, version, _account_id, bound_member = binding_info
    binding = Binding(
        version=version,
        slot=slot,
        member=bound_member,
        account=saved.id,
        shared=False,
    )
    route = await asyncio.wait_for(route_fn(binding), timeout=VERIFY_TIMEOUT_SECONDS)
    prepared = await asyncio.wait_for(
        route.client.prepare_request(
            prompt="OK",
            model=VERIFY_MODEL,
            max_tokens=8,
            ctx=route.ctx,
        ),
        timeout=VERIFY_TIMEOUT_SECONDS,
    )
    output = await asyncio.wait_for(
        route.client.generate_content(model=VERIFY_MODEL, prepared=prepared),
        timeout=VERIFY_TIMEOUT_SECONDS,
    )
    text = getattr(output, "text", None)
    has_text = isinstance(text, str) and bool(text.strip())
    if not has_text:
        candidates = getattr(output, "candidates", None) or []
        if candidates:
            cand = candidates[0]
            parts = getattr(cand, "parts", None)
            if parts is None:
                content = getattr(cand, "content", None)
                parts = getattr(content, "parts", None) or []
            for p in parts:
                pt = getattr(p, "text", None)
                kind = getattr(p, "kind", "text")
                if kind == "text" and isinstance(pt, str) and pt.strip():
                    has_text = True
                    break
    usage = getattr(output, "usage", None)
    usage_dict = None
    if isinstance(usage, dict):
        p_tok = usage.get("prompt_tokens")
        c_tok = usage.get("completion_tokens")
        if isinstance(p_tok, int) and isinstance(c_tok, int):
            usage_dict = {
                "prompt_tokens": p_tok,
                "completion_tokens": c_tok,
            }
    return has_text, usage_dict


async def _renew_bound_account(
    family: Any,
    runtime_state: Any,
    lookup_fn: Any,
    raw_text: str,
    *,
    allow_paused: bool = False,
    actor: str = "member",
    probe_email: Any = None,
    probe_tier: Any = None,
    verify_probe: Any = None,
    probe_session: Any = None,
) -> dict[str, object]:
    storage_state = extract_single_cookie_input(raw_text)

    state = lookup_fn()
    if state is None:
        raise SelfImportError(
            403,
            "该槽位尚未绑定账号" if actor == "admin" else "成员未绑定或线路已暂停",
        )
    if state[3] and not allow_paused:
        raise SelfImportError(403, "成员未绑定或线路已暂停")
    if state[4]:
        raise SelfImportError(409, "线路正在换绑中，请稍后再试")
    slot, version, account_id, _paused, _draining, bound_member = state

    account = family.service.get_account(account_id)
    if account is None:
        raise SelfImportError(409, "当前绑定账号不存在，请联系管理员")
    if not account.enabled:
        raise SelfImportError(403, "当前绑定账号已停用，请联系管理员")
    expected_email = (account.email or "").strip().lower()
    if not expected_email:
        raise SelfImportError(409, "当前绑定账号缺少邮箱记录，请联系管理员处理")

    raw_cookies = storage_state.get("cookies")
    cookie_dict = {
        str(c.get("name") or ""): str(c.get("value") or "")
        for c in (raw_cookies if isinstance(raw_cookies, list) else [])
        if isinstance(c, dict) and c.get("name")
    }
    if not cookie_dict:
        raise SelfImportError(400, "未解析到有效的 Cookie 条目，请检查导出格式")

    auth_user = account.auth_user or "0"
    if probe_email is None or probe_tier is None:
        from aistudio_api.infrastructure.account.cookie_parser import (
            probe_account_benefit_tier,
            probe_account_email,
        )

        if probe_email is None:
            probe_email = probe_account_email
        if probe_tier is None:
            probe_tier = probe_account_benefit_tier

    probed_email = None
    with contextlib.suppress(Exception):
        probed_email = await probe_email(cookie_dict, auth_user=auth_user)
    if not isinstance(probed_email, str) or not probed_email.strip():
        raise SelfImportError(
            400, "无法验证该 Cookies 对应的 Google 账号，请确认已完整复制且登录未失效"
        )
    if probed_email.strip().lower() != expected_email:
        mismatch_msg = (
            "该 Cookies 与该槽位当前绑定的 Google 账号不一致；如需更换新账号请通过 SSH 后台导入并在设备验证后换绑"
            if actor == "admin"
            else "该 Cookies 与当前绑定的 Google 账号不一致；如需更换新账号请联系管理员"
        )
        raise SelfImportError(403, mismatch_msg)

    probed_tier = None
    with contextlib.suppress(Exception):
        probed_tier = await probe_tier(cookie_dict, auth_user=auth_user, default=None)
    old_tier = account.tier or "Free"
    if isinstance(probed_tier, str) and probed_tier.strip():
        new_tier = (
            "Ultra_20X"
            if old_tier == "Ultra_20X" and probed_tier == "Ultra"
            else probed_tier
        )
    else:
        new_tier = old_tier

    latest_state = lookup_fn()
    if (
        latest_state is None
        or latest_state[:3] != (slot, version, account_id)
        or (latest_state[3] and not allow_paused)
        or latest_state[4]
    ):
        raise SelfImportError(409, "账号或线路状态已变化，请刷新页面后重试")

    latest = family.service.get_account(account_id)
    if (
        latest is None
        or not latest.enabled
        or (latest.email or "").strip().lower() != expected_email
    ):
        raise SelfImportError(409, "账号或线路状态已变化，请刷新页面后重试")

    saved = family.service.save_account_from_cookies(
        name=latest.name,
        email=latest.email,
        storage_state=storage_state,
        account_id=latest.id,
        auth_user=latest.auth_user or "0",
        cookie_id=f"cookie_{secrets.token_hex(4)}",
        tier=new_tier,
        enabled=True,
        group=getattr(latest, "group", "default") or "default",
        notes=getattr(latest, "notes", "") or "",
    )

    rotator = getattr(runtime_state, "rotator", None)
    if rotator is not None:
        rotator.add_account(saved.id)
        rotator.clear_cooldown(saved.id)

    client_obj = getattr(runtime_state, "client", None)
    active_acc = family.service.get_active_account()
    if (
        client_obj is not None
        and getattr(client_obj, "session", None) is not None
        and active_acc is not None
        and active_acc.id == saved.id
    ):
        await family.service.activate_account(saved.id, client_obj.session)

    with contextlib.suppress(Exception):
        from aistudio_api.infrastructure.gateway import model_discovery

        model_discovery.invalidate_cache()

    verified = False
    verify_note = "凭据已保存，自动测试遇到上游波动，当前为待验证，可直接发对话使用。"
    probe_fn = verify_probe if verify_probe is not None else _default_verify_probe
    try:
        has_text, usage_info = await probe_fn(
            family, (slot, version, saved.id, bound_member), saved
        )
        if has_text:
            rec = Usage(family.bindings.db, version)
            rec.start(VERIFY_MODEL, False, False)
            rec.route = ("native", "verify_probe", False, False, False, 8)
            rec.round = 1
            rec.dispatch()
            rec.observe(1, 1, 0, 0, 0)
            rec.delivery = "valid_output"
            rec.outcome = "terminal"
            if isinstance(usage_info, dict):
                p_tok = usage_info.get("prompt_tokens")
                c_tok = usage_info.get("completion_tokens")
                if isinstance(p_tok, int) and isinstance(c_tok, int):
                    rec.counts = {
                        "prompt_tokens": p_tok,
                        "completion_tokens": c_tok,
                    }
                    rec.finish("reported")
                else:
                    rec.finish("unknown")
            else:
                rec.finish("unknown")
            rec.close()
            verified = True
            verify_note = "已通过 3.5 Flash Lite 实测验证，状态已转为登录正常。"
    except SessionExpiredError:
        alive = True
        if probe_session is None:
            from aistudio_api.infrastructure.account.cookie_parser import (
                probe_aistudio_session,
            )

            session_probe = probe_aistudio_session
        else:
            session_probe = probe_session
        with contextlib.suppress(Exception):
            alive, _ = await session_probe(cookie_dict)
        if not alive:
            if rotator is not None:
                record_exp = getattr(rotator, "record_session_expired", None)
                if callable(record_exp):
                    record_exp(saved.id, model=VERIFY_MODEL)
            verify_note = "凭据已保存，但自动测试提示登录态仍无效，请重新登录后导出 Cookies。"
    except Exception:
        pass

    stats = rotator.get_account_stats(saved.id) if rotator is not None else None
    if actor == "admin":
        log.info(
            "管理员快速续期凭据完成: slot=%d member=%d verified=%s",
            slot,
            bound_member,
            verified,
        )
    else:
        log.info(
            "成员自助续期凭据完成: slot=%d member=%d verified=%s",
            slot,
            bound_member,
            verified,
        )
    return {
        "ok": True,
        "cookie_count": len(raw_cookies),
        "verified": verified,
        "verify_note": verify_note,
        "health": health(
            family.bindings.db, saved, stats, ready(family.service, saved)
        ),
    }


async def renew_member_cookies(
    family: Any,
    runtime_state: Any,
    member: int,
    raw_text: str,
    *,
    probe_email: Any = None,
    probe_tier: Any = None,
    verify_probe: Any = None,
    probe_session: Any = None,
) -> dict[str, object]:
    return await _renew_bound_account(
        family,
        runtime_state,
        lambda: _member_binding(family.bindings, member),
        raw_text,
        allow_paused=False,
        actor="member",
        probe_email=probe_email,
        probe_tier=probe_tier,
        verify_probe=verify_probe,
        probe_session=probe_session,
    )


async def renew_slot_cookies(
    family: Any,
    runtime_state: Any,
    slot: int,
    raw_text: str,
    *,
    probe_email: Any = None,
    probe_tier: Any = None,
    verify_probe: Any = None,
    probe_session: Any = None,
) -> dict[str, object]:
    return await _renew_bound_account(
        family,
        runtime_state,
        lambda: _slot_binding(family.bindings, slot),
        raw_text,
        allow_paused=True,
        actor="admin",
        probe_email=probe_email,
        probe_tier=probe_tier,
        verify_probe=verify_probe,
        probe_session=probe_session,
    )
