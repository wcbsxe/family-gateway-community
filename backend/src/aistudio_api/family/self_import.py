"""Restricted member self-service renewal for an existing bound Google account."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import secrets
import time
from collections.abc import Callable
from copy import deepcopy
from typing import Any
from weakref import WeakKeyDictionary

from fastapi import HTTPException

from aistudio_api.domain.errors import SessionExpiredError, UsageLimitExceeded

from .admin import health, ready
from .bindings import Binding
from .sessions import Route, current as family_route_var
from .usage import Usage, UsageLedgerError, current_usage

log = logging.getLogger("aistudio.family.self_import")

MAX_COOKIES_TEXT_CHARS = 256 * 1024
VERIFY_MODEL = "gemini-3.5-flash-lite"
RENEW_TOTAL_BUDGET_SECONDS = 24.0
EMAIL_PROBE_TIMEOUT_SECONDS = 8.0
TIER_PROBE_TIMEOUT_SECONDS = 4.0
ACTIVATE_TIMEOUT_SECONDS = 3.0
VERIFY_TIMEOUT_SECONDS = 10.0
SESSION_PROBE_TIMEOUT_SECONDS = 4.0
MIN_VERIFY_BUDGET_SECONDS = 3.0


class _VerifySkipped(Exception):
    def __init__(self, note: str):
        super().__init__(note)
        self.note = note

_SAVE_LOCKS: WeakKeyDictionary[asyncio.AbstractEventLoop, dict[str, asyncio.Lock]] = (
    WeakKeyDictionary()
)


def _account_save_lock(account_id: str) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    locks = _SAVE_LOCKS.setdefault(loop, {})
    lock = locks.get(account_id)
    if lock is None:
        lock = asyncio.Lock()
        locks[account_id] = lock
    return lock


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


def _extract_usage_dict(output: Any) -> dict[str, int] | None:
    usage = getattr(output, "usage", None)
    if isinstance(usage, dict):
        p_tok = usage.get("prompt_tokens")
        c_tok = usage.get("completion_tokens")
        if (
            type(p_tok) is int
            and type(c_tok) is int
            and p_tok >= 0
            and c_tok >= 0
        ):
            return {
                "prompt_tokens": p_tok,
                "completion_tokens": c_tok,
            }
    return None


def _output_has_text(output: Any) -> bool:
    candidates = getattr(output, "candidates", None) or []
    if candidates:
        cand = candidates[0]
        ct = getattr(cand, "text", None)
        if isinstance(ct, str) and ct.strip():
            return True
        parts = getattr(cand, "parts", None)
        if parts is None:
            content = getattr(cand, "content", None)
            parts = getattr(content, "parts", None) or []
        for p in parts:
            pt = getattr(p, "text", None)
            kind = getattr(p, "kind", "text")
            if (
                kind == "text"
                and not getattr(p, "thought", False)
                and isinstance(pt, str)
                and pt.strip()
            ):
                return True
        return False
    text = getattr(output, "text", None)
    return isinstance(text, str) and bool(text.strip())


def _observe_model_output(
    rec: Usage | None, output: Any
) -> tuple[bool, dict[str, object] | None]:
    candidates = getattr(output, "candidates", None) or []
    cand = candidates[0] if candidates else None
    finish_reason = getattr(cand, "finish_reason", None) if cand is not None else None
    text_val = getattr(cand, "text", None) if cand is not None else getattr(output, "text", None)
    text_str = text_val.strip() if isinstance(text_val, str) else ""
    thinking_val = getattr(cand, "thinking", "") if cand is not None else ""
    has_thinking = bool(thinking_val)
    if cand is not None:
        parts = getattr(cand, "parts", None)
        if parts is None:
            content = getattr(cand, "content", None)
            parts = getattr(content, "parts", None) or []
        if not text_str:
            joined = "".join(
                getattr(p, "text", "")
                for p in parts
                if getattr(p, "kind", "text") == "text"
                and not getattr(p, "thought", False)
                and isinstance(getattr(p, "text", None), str)
            ).strip()
            if joined:
                text_str = joined
        if not has_thinking:
            has_thinking = any(
                (getattr(p, "thought", False) or getattr(p, "kind", "") == "thinking")
                and bool(getattr(p, "text", ""))
                for p in parts
            )
    tools = getattr(cand, "function_calls", None) if cand is not None else None
    images = getattr(cand, "images", None) if cand is not None else None
    usage = getattr(output, "usage", None)
    usage_dict = dict(usage) if isinstance(usage, dict) else None
    if rec is not None and rec.pending:
        rec.observe(
            finish_reason,
            text_str,
            "thinking" if has_thinking else "",
            tools or [],
            images or [],
        )
        rec.outcome = "parsed" if cand is not None else "terminal"
        rec.counts = dict(usage_dict) if usage_dict is not None else {}
        rec.finish("reported")
    return bool(text_str), usage_dict


def _uses_real_transport_dispatch(client: Any) -> bool:
    from aistudio_api.infrastructure.gateway.client import AIStudioClient
    from aistudio_api.infrastructure.gateway.session import GatewaySession
    from aistudio_api.infrastructure.gateway.transport import HTTPStreamTransport

    if not isinstance(client, AIStudioClient):
        return False
    session = getattr(client, "session", None)
    if not isinstance(session, GatewaySession):
        return False
    if getattr(type(session), "send_request", None) is not GatewaySession.send_request:
        return False
    if "send_request" in getattr(session, "__dict__", {}):
        return False
    transport = getattr(session, "_transport", None)
    if not isinstance(transport, HTTPStreamTransport):
        return False
    if (
        getattr(type(transport), "send_request", None)
        is not HTTPStreamTransport.send_request
    ):
        return False
    return "send_request" not in getattr(transport, "__dict__", {})


async def _default_verify_probe(
    family: Any,
    binding_info: tuple[int, int, str, int],
    saved: Any,
    *,
    rec: Usage | None = None,
    timeout_fn: Callable[[], float] | None = None,
    before_dispatch: Callable[[], None] | None = None,
) -> tuple[bool, dict[str, object] | None]:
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

    def _step_timeout() -> float:
        if timeout_fn is None:
            return VERIFY_TIMEOUT_SECONDS
        val = timeout_fn()
        if val <= 0:
            raise TimeoutError("verify budget exhausted")
        return val

    route_timeout = _step_timeout()
    route = await asyncio.wait_for(route_fn(binding), timeout=route_timeout)
    prep_timeout = _step_timeout()
    prepared = await asyncio.wait_for(
        route.client.prepare_request(
            prompt="OK",
            model=VERIFY_MODEL,
            max_tokens=8,
            ctx=route.ctx,
        ),
        timeout=prep_timeout,
    )
    if before_dispatch is not None:
        before_dispatch()
    gen_timeout = _step_timeout()

    from aistudio_api.infrastructure.gateway.client import AIStudioClient

    real_transport = _uses_real_transport_dispatch(route.client)
    is_real_client = isinstance(route.client, AIStudioClient)
    if rec is not None:
        rec.start(VERIFY_MODEL, False, False)
        rec.route = ("native", "verify_probe", False, False, False, 8)
        rec.round = 1
        if not real_transport:
            rec.dispatch()

    # Keep current_usage bound for real AIStudioClient/HTTPStreamTransport so transport.py
    # records dispatch right before network send (0 attempts if header building fails,
    # fail-closed if ledger write fails). For non-real test stubs, reset current_usage
    # to avoid double-dispatch when a stub manually invokes usage.dispatch().
    usage_token = current_usage.set(rec if is_real_client else None)
    route_token = family_route_var.set(route) if isinstance(route, Route) else None
    family.bindings.active[slot] += 1
    try:
        output = await asyncio.wait_for(
            route.client.generate_content(model=VERIFY_MODEL, prepared=prepared),
            timeout=gen_timeout,
        )
    finally:
        family.bindings.active[slot] -= 1
        if not family.bindings.active[slot] and slot in family.bindings.draining:
            family.bindings.draining[slot].set()
        if route_token is not None:
            family_route_var.reset(route_token)
        current_usage.reset(usage_token)
    return _observe_model_output(rec, output)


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
    budget_seconds: float | None = None,
    clock: Callable[[], float] = time.monotonic,
) -> dict[str, object]:
    effective_budget = (
        RENEW_TOTAL_BUDGET_SECONDS
        if budget_seconds is None
        else max(0.5, min(float(budget_seconds), RENEW_TOTAL_BUDGET_SECONDS))
    )
    deadline = clock() + effective_budget

    def _remaining() -> float:
        return max(0.0, deadline - clock())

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
    initial_cookie_id = getattr(account, "cookie_id", None)
    initial_last_used = getattr(account, "last_used", None)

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

    email_timeout = min(EMAIL_PROBE_TIMEOUT_SECONDS, _remaining())
    if email_timeout <= 0:
        raise SelfImportError(504, "核对 Google 账号超时，请稍后重试")
    probed_email = None
    try:
        probed_email = await asyncio.wait_for(
            probe_email(cookie_dict, auth_user=auth_user),
            timeout=email_timeout,
        )
    except TimeoutError as exc:
        raise SelfImportError(504, "核对 Google 账号超时，请稍后重试") from exc
    except Exception:
        probed_email = None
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
    tier_timeout = min(TIER_PROBE_TIMEOUT_SECONDS, _remaining())
    if tier_timeout > 0.2:
        with contextlib.suppress(Exception):
            probed_tier = await asyncio.wait_for(
                probe_tier(cookie_dict, auth_user=auth_user, default=None),
                timeout=tier_timeout,
            )
    old_tier = account.tier or "Free"
    if isinstance(probed_tier, str) and probed_tier.strip():
        new_tier = (
            "Ultra_20X"
            if old_tier == "Ultra_20X" and probed_tier == "Ultra"
            else probed_tier
        )
    else:
        new_tier = old_tier

    rotator = getattr(runtime_state, "rotator", None)
    new_cookie_id = f"cookie_{secrets.token_hex(4)}"
    activation_ok = True
    skip_note_override: str | None = None
    async with _account_save_lock(account_id):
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
        latest_cookie_id = getattr(latest, "cookie_id", None)
        if initial_cookie_id is not None:
            if latest_cookie_id != initial_cookie_id:
                raise SelfImportError(409, "账号或线路状态已变化，请刷新页面后重试")
        elif getattr(latest, "last_used", None) != initial_last_used:
            raise SelfImportError(409, "账号或线路状态已变化，请刷新页面后重试")

        saved = family.service.save_account_from_cookies(
            name=latest.name,
            email=latest.email,
            storage_state=storage_state,
            account_id=latest.id,
            auth_user=latest.auth_user or "0",
            cookie_id=new_cookie_id,
            tier=new_tier,
            enabled=True,
            group=getattr(latest, "group", "default") or "default",
            notes=getattr(latest, "notes", "") or "",
        )
        saved_cookie_id = getattr(saved, "cookie_id", None) or new_cookie_id

        if rotator is not None:
            rotator.add_account(saved.id)
            clear_exp = getattr(rotator, "clear_session_expired", None)
            if callable(clear_exp):
                clear_exp(saved.id)
            else:
                rotator.clear_cooldown(saved.id)

        activation_status = "not_needed"
        client_obj = getattr(runtime_state, "client", None)
        active_acc = family.service.get_active_account()
        if (
            client_obj is not None
            and getattr(client_obj, "session", None) is not None
            and active_acc is not None
            and active_acc.id == saved.id
        ):
            act_timeout = min(ACTIVATE_TIMEOUT_SECONDS, _remaining())
            if act_timeout <= 0:
                activation_ok = False
                activation_status = "timeout"
                skip_note_override = (
                    "凭据已保存，但内存会话激活超时，已跳过自动测试，当前为待验证。"
                )
            else:
                try:
                    act_result = await asyncio.wait_for(
                        family.service.activate_account(saved.id, client_obj.session),
                        timeout=act_timeout,
                    )
                    if act_result is None:
                        activation_ok = False
                        activation_status = "empty"
                        log.warning("续期保存后激活内存会话返回空结果: slot=%d", slot)
                        skip_note_override = (
                            "凭据已保存，但内存会话未返回激活结果，已跳过自动测试，当前为待验证。"
                        )
                    else:
                        activation_status = "ok"
                except TimeoutError:
                    activation_ok = False
                    activation_status = "timeout"
                    log.warning("续期保存后激活内存会话超时: slot=%d", slot)
                    skip_note_override = (
                        "凭据已保存，但内存会话激活超时，已跳过自动测试，当前为待验证。"
                    )
                except Exception:
                    activation_ok = False
                    activation_status = "error"
                    log.warning("续期保存后激活内存会话失败: slot=%d", slot)
                    skip_note_override = (
                        "凭据已保存，但内存会话激活失败，已跳过自动测试，当前为待验证。"
                    )

    with contextlib.suppress(Exception):
        from aistudio_api.infrastructure.gateway import model_discovery

        model_discovery.invalidate_cache()

    def _is_generation_current() -> bool:
        cur_state = lookup_fn()
        if (
            cur_state is None
            or cur_state[:3] != (slot, version, saved.id)
            or (cur_state[3] and not allow_paused)
            or cur_state[4]
        ):
            return False
        cur_acc = family.service.get_account(saved.id)
        if cur_acc is None or not cur_acc.enabled:
            return False
        gen_fn = getattr(family.service, "is_cookie_generation_current", None)
        if callable(gen_fn):
            return bool(gen_fn(saved.id, saved_cookie_id))
        cur_cid = getattr(cur_acc, "cookie_id", None)
        if cur_cid is not None:
            return cur_cid == saved_cookie_id
        return True

    def _verify_model_cooling() -> bool:
        if rotator is None:
            return False
        cur_stats = rotator.get_account_stats(saved.id)
        if cur_stats is None:
            return False
        with contextlib.suppress(Exception):
            return bool(deepcopy(cur_stats).get_cooldown_remaining(VERIFY_MODEL) > 0)
        return False

    def _assert_can_dispatch() -> None:
        if not _is_generation_current():
            raise _VerifySkipped(
                "凭据在保存后已被更新或线路状态变化，已跳过自动验证。"
            )
        if _verify_model_cooling():
            raise _VerifySkipped(
                "凭据已保存，3.5 Flash Lite 当前处于冷却中，已跳过自动测试，当前为待验证。"
            )
        if _remaining() < MIN_VERIFY_BUDGET_SECONDS:
            raise _VerifySkipped(
                "凭据已保存，剩余验证时间不足，当前为待验证，可直接发对话使用。"
            )

    verified = False
    verify_note = "凭据已保存，自动测试遇到上游波动，当前为待验证，可直接发对话使用。"
    skip_verify = False

    if skip_note_override is not None:
        skip_verify = True
        verify_note = skip_note_override
    elif not _is_generation_current():
        skip_verify = True
        verify_note = "凭据在保存后已被更新或线路状态变化，已跳过旧验证。"
    elif _remaining() < MIN_VERIFY_BUDGET_SECONDS:
        skip_verify = True
        verify_note = "凭据已保存，剩余验证时间不足，当前为待验证，可直接发对话使用。"
    elif _verify_model_cooling():
        skip_verify = True
        verify_note = "凭据已保存，3.5 Flash Lite 当前处于冷却中，已跳过自动测试，当前为待验证。"

    rec: Usage | None = None
    if not skip_verify:
        rec = Usage(
            family.bindings.db,
            version,
            before_dispatch=_assert_can_dispatch,
        )
        try:
            if verify_probe is not None:
                _assert_can_dispatch()
                probe_timeout = min(VERIFY_TIMEOUT_SECONDS, _remaining())
                if probe_timeout < MIN_VERIFY_BUDGET_SECONDS:
                    raise _VerifySkipped(
                        "凭据已保存，剩余验证时间不足，当前为待验证，可直接发对话使用。"
                    )
                rec.start(VERIFY_MODEL, False, False)
                rec.route = ("native", "verify_probe", False, False, False, 8)
                rec.round = 1
                rec.dispatch()
                has_text, usage_info = await asyncio.wait_for(
                    verify_probe(
                        family, (slot, version, saved.id, bound_member), saved
                    ),
                    timeout=probe_timeout,
                )
            else:
                has_text, usage_info = await _default_verify_probe(
                    family,
                    (slot, version, saved.id, bound_member),
                    saved,
                    rec=rec,
                    timeout_fn=lambda: min(VERIFY_TIMEOUT_SECONDS, _remaining()),
                    before_dispatch=_assert_can_dispatch,
                )

            if rec.pending:
                rec.observe(None, "ok" if has_text else "", "", [], [])
                rec.outcome = "terminal"
                rec.counts = dict(usage_info) if isinstance(usage_info, dict) else {}
                rec.finish("reported")

            if has_text and _is_generation_current():
                rec.delivery = "valid_output"
                verified = True
                verify_note = "已通过 3.5 Flash Lite 实测验证，状态已转为登录正常。"
            elif has_text:
                rec.delivery = "unconfirmed"
                verified = False
                verify_note = "凭据在验证期间已被更新，已忽略旧验证结果。"
            else:
                rec.delivery = "unconfirmed"
                verified = False
                verify_note = "凭据已保存，自动测试未返回有效正文，当前为待验证，可直接发对话使用。"
        except _VerifySkipped as exc:
            verify_note = exc.note
        except UsageLimitExceeded as exc:
            rec.outcome = "rate_limited"
            rec.finish("unknown")
            if _is_generation_current() and rotator is not None:
                from aistudio_api.application.error_classifier import (
                    clean_upstream_error_message,
                    is_daily_quota_message,
                )
                from aistudio_api.domain.errors import parse_quota_error_info

                upstream_detail = clean_upstream_error_message(str(exc))
                quota_info = exc.quota_info or parse_quota_error_info(
                    upstream_detail, str(exc)
                )
                is_daily_msg = quota_info.is_daily or is_daily_quota_message(
                    upstream_detail
                )
                record_rl = getattr(rotator, "record_rate_limited", None)
                if callable(record_rl):
                    record_rl(
                        saved.id,
                        model=VERIFY_MODEL,
                        daily=is_daily_msg,
                        quota_info=quota_info,
                    )
                verify_note = "凭据已保存，3.5 Flash Lite 触发限流并已记录冷却，当前为待验证。"
            else:
                verify_note = "凭据在验证期间已更新或线路状态变化，已忽略旧限流结果。"
        except SessionExpiredError:
            rec.outcome = "error"
            rec.finish("unknown")
            if _is_generation_current() and _remaining() > 0.2:
                alive: bool | None = None
                if probe_session is None:
                    from aistudio_api.infrastructure.account.cookie_parser import (
                        probe_aistudio_session,
                    )

                    session_probe = probe_aistudio_session
                else:
                    session_probe = probe_session
                with contextlib.suppress(Exception):
                    probe_res = await asyncio.wait_for(
                        session_probe(cookie_dict),
                        timeout=min(SESSION_PROBE_TIMEOUT_SECONDS, _remaining()),
                    )
                    if isinstance(probe_res, tuple) and probe_res:
                        if probe_res[0] is False:
                            alive = False
                        elif probe_res[0] is True and (
                            len(probe_res) < 2 or probe_res[1] == "ok"
                        ):
                            alive = True
                if alive is False and _is_generation_current():
                    if rotator is not None:
                        record_exp = getattr(rotator, "record_session_expired", None)
                        if callable(record_exp):
                            record_exp(saved.id, model=VERIFY_MODEL)
                    verify_note = "凭据已保存，但自动测试提示登录态仍无效，请重新登录后导出 Cookies。"
        except TimeoutError:
            rec.outcome = "timeout"
            rec.finish("unknown")
        except asyncio.CancelledError:
            rec.outcome = "interrupted"
            rec.finish("unknown")
            raise
        except UsageLedgerError:
            verify_note = "凭据已保存，用量账本暂不可用，已跳过自动测试，当前为待验证。"
        except HTTPException as exc:
            rec.outcome = "error"
            rec.finish("unknown")
            if not _is_generation_current():
                verify_note = "凭据在验证期间已更新或线路状态变化，已跳过旧验证。"
            else:
                detail = (
                    exc.detail.strip()
                    if isinstance(exc.detail, str) and exc.detail.strip()
                    else "验证路由暂不可用"
                )
                verify_note = f"凭据已保存，{detail}，已跳过自动测试，当前为待验证。"
        except Exception:
            rec.outcome = "error"
            rec.finish("unknown")
        finally:
            rec.close()

    current_acc = family.service.get_account(saved.id)
    stats = rotator.get_account_stats(saved.id) if rotator is not None else None
    health_data = health(
        family.bindings.db,
        current_acc,
        stats,
        ready(family.service, current_acc),
    )
    if verified and (
        rec is None
        or not rec.delivery_written
        or health_data.get("state") == "pending"
    ):
        log.warning(
            "续期验证已通过但交付状态记录未同步: slot=%d member=%d delivery_written=%s health=%s",
            slot,
            bound_member,
            bool(rec and rec.delivery_written),
            health_data.get("state"),
        )
        verified = False
        if rec is None or not rec.delivery_written:
            verify_note = (
                "3.5 Flash Lite 实测已通过，但交付状态记录写入失败，面板暂仍显示待验证，无需重复提交。"
            )
        else:
            verify_note = (
                "3.5 Flash Lite 实测已通过，但面板状态尚未同步（可能已有更新的凭据），当前暂仍显示待验证。"
            )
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
        "activated": activation_ok,
        "activation_status": activation_status,
        "cookie_count": len(raw_cookies),
        "verified": verified,
        "verify_note": verify_note,
        "health": health_data,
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
    budget_seconds: float | None = None,
    clock: Callable[[], float] = time.monotonic,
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
        budget_seconds=budget_seconds,
        clock=clock,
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
    budget_seconds: float | None = None,
    clock: Callable[[], float] = time.monotonic,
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
        budget_seconds=budget_seconds,
        clock=clock,
    )
