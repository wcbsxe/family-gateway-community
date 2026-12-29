"""Admin account-pool management helpers with strict privacy & binding guards."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import re
import secrets
import sqlite3
from typing import Any

from .admin import health, ready
from .audit import record_audit
from .registry import _reject_secrets
from .self_import import (
    EMAIL_PROBE_TIMEOUT_SECONDS,
    TIER_PROBE_TIMEOUT_SECONDS,
    SelfImportError,
    extract_single_cookie_input,
)

VALID_TIERS = ("Free", "Pro", "Ultra", "Ultra_20X")
_CTRL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
_AUTH_USER_RE = re.compile(r"^\d{1,2}$")


def mask_email(email: str | None) -> str:
    """Redact email address while keeping minimal identification cues."""
    if not email or not isinstance(email, str):
        return ""
    cleaned = email.strip()
    if not cleaned:
        return ""
    if "@" not in cleaned:
        return f"{cleaned[0]}***"
    local, domain = cleaned.rsplit("@", 1)
    if not local:
        masked_local = "***"
    elif len(local) == 1:
        masked_local = "*"
    elif len(local) == 2:
        masked_local = f"{local[0]}*"
    else:
        masked_local = f"{local[:2]}***"

    if "." in domain:
        host, tld = domain.rsplit(".", 1)
        masked_host = f"{host[0]}***" if len(host) > 1 else ("*" if host else "***")
        masked_domain = f"{masked_host}.{tld}"
    else:
        masked_domain = f"{domain[0]}***" if len(domain) > 1 else ("*" if domain else "***")
    return f"{masked_local}@{masked_domain}"


def _audit_id(account_id: str, provided: str = "") -> str:
    if provided:
        return provided[:32]
    return hashlib.sha256(account_id.encode("utf-8")).hexdigest()[:16]


def serialize_account(
    db: sqlite3.Connection,
    service: Any,
    rotator: Any,
    account: Any,
    bound_slots: list[int],
    alias_id: str,
) -> dict[str, Any]:
    stats = rotator.get_account_stats(account.id) if rotator is not None else None
    has_file = ready(service, account)
    return {
        "id": alias_id,
        "email_masked": mask_email(getattr(account, "email", None)),
        "tier": getattr(account, "tier", "") or "Free",
        "enabled": bool(getattr(account, "enabled", False)),
        "ready": has_file,
        "auth_user": str(getattr(account, "auth_user", "0") or "0"),
        "notes": str(getattr(account, "notes", "") or ""),
        "last_used": getattr(account, "last_used", None) or "",
        "health": health(db, account, stats, has_file),
        "bound_slots": sorted(int(s) for s in bound_slots),
        "can_delete": len(bound_slots) == 0,
    }


def _clean_notes(raw: Any) -> str:
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise SelfImportError(400, "备注必须是字符串")
    cleaned = _CTRL_CHARS_RE.sub("", raw).strip()
    if len(cleaned) > 200:
        raise SelfImportError(400, "备注长度不能超过 200 字符")
    try:
        _reject_secrets(cleaned)
    except ValueError as exc:
        raise SelfImportError(400, str(exc)) from exc
    return cleaned


def _normalize_tier_input(raw: Any) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise SelfImportError(400, "订阅等级格式无效")
    val = raw.strip()
    if not val:
        return ""
    if val not in VALID_TIERS:
        raise SelfImportError(400, "订阅等级仅支持 Free / Pro / Ultra / Ultra_20X")
    return val


async def import_new_account(
    family: Any,
    runtime_state: Any,
    raw_cookies: str,
    *,
    notes: str = "",
    tier: str | None = None,
    auth_user: str = "0",
    budget_seconds: float = 20.0,
    probe_email: Any = None,
    probe_tier: Any = None,
    actor: str = "admin",
) -> dict[str, Any]:
    clean_notes = _clean_notes(notes)
    clean_tier = _normalize_tier_input(tier)
    clean_auth_user = str(auth_user or "0").strip()
    if not _AUTH_USER_RE.fullmatch(clean_auth_user):
        raise SelfImportError(400, "auth_user 格式无效")

    storage_state = extract_single_cookie_input(raw_cookies)
    raw_list = storage_state.get("cookies")
    cookie_dict = {
        str(c.get("name") or ""): str(c.get("value") or "")
        for c in (raw_list if isinstance(raw_list, list) else [])
        if isinstance(c, dict) and c.get("name")
    }
    if not cookie_dict:
        raise SelfImportError(400, "未解析到有效的 Cookie 条目，请检查导出格式")

    if probe_email is None or (clean_tier is None and probe_tier is None):
        from aistudio_api.infrastructure.account.cookie_parser import (
            probe_account_benefit_tier,
            probe_account_email,
        )

        if probe_email is None:
            probe_email = probe_account_email
        if probe_tier is None:
            probe_tier = probe_account_benefit_tier

    eff_budget = max(1.0, min(float(budget_seconds), 30.0))
    email_timeout = min(EMAIL_PROBE_TIMEOUT_SECONDS, eff_budget)
    try:
        probed_email = await asyncio.wait_for(
            probe_email(cookie_dict, auth_user=clean_auth_user),
            timeout=email_timeout,
        )
    except TimeoutError as exc:
        raise SelfImportError(504, "探测 Google 账号超时，请稍后重试") from exc
    except Exception:
        probed_email = None
    if not isinstance(probed_email, str) or not probed_email.strip():
        raise SelfImportError(
            400, "无法验证该 Cookies 对应的 Google 账号，请确认已完整复制且登录未失效"
        )
    email_norm = probed_email.strip().lower()

    for existing in family.service.list_accounts():
        ex_email = (getattr(existing, "email", None) or "").strip().lower()
        ex_au = str(getattr(existing, "auth_user", "0") or "0")
        if ex_email and ex_email == email_norm and ex_au == clean_auth_user:
            raise SelfImportError(
                409,
                "该 Google 账号已存在于账号池中，请使用对应线路的『快速续期』更新凭据",
            )

    resolved_tier = clean_tier
    if not resolved_tier:
        probed_t = None
        with contextlib.suppress(Exception):
            probed_t = await asyncio.wait_for(
                probe_tier(cookie_dict, auth_user=clean_auth_user, default=None),
                timeout=min(TIER_PROBE_TIMEOUT_SECONDS, eff_budget),
            )
        resolved_tier = (
            probed_t if isinstance(probed_t, str) and probed_t in VALID_TIERS else "Free"
        )

    cookie_id = f"cookie_{secrets.token_hex(4)}"
    masked = mask_email(probed_email)
    saved = family.service.save_account_from_cookies(
        name=masked or "imported-account",
        email=probed_email.strip(),
        storage_state=storage_state,
        auth_user=clean_auth_user,
        cookie_id=cookie_id,
        tier=resolved_tier,
        enabled=True,
        notes=clean_notes,
    )

    rotator = getattr(runtime_state, "rotator", None)
    if rotator is not None and callable(getattr(rotator, "add_account", None)):
        rotator.add_account(saved.id)

    with contextlib.suppress(Exception):
        from aistudio_api.infrastructure.gateway import model_discovery

        model_discovery.invalidate_cache()

    record_audit(
        family.bindings.db,
        actor=actor,
        action="account_import",
        target_type="account",
        target_id=_audit_id(saved.id),
        detail={"tier": resolved_tier, "auth_user": clean_auth_user},
    )
    return {
        "id": saved.id,
        "email_masked": masked,
        "tier": resolved_tier,
        "enabled": bool(getattr(saved, "enabled", True)),
        "ready": ready(family.service, saved),
        "auth_user": clean_auth_user,
        "notes": clean_notes,
    }


def _bound_slots_for(db: sqlite3.Connection, account_id: str) -> list[tuple[int, bool]]:
    rows = db.execute(
        """SELECT b.slot, s.paused
           FROM bindings b JOIN slots s ON s.id = b.slot
           WHERE b.ended_ns IS NULL AND b.account = ?
           ORDER BY b.slot""",
        (account_id,),
    ).fetchall()
    return [(int(s), bool(p)) for s, p in rows]


async def execute_account_action(
    family: Any,
    runtime_state: Any,
    real_account_id: str,
    action: str,
    params: dict[str, Any] | None = None,
    *,
    probe_tier: Any = None,
    actor: str = "admin",
    audit_target_id: str = "",
) -> dict[str, Any]:
    account = family.service.get_account(real_account_id)
    if account is None:
        raise SelfImportError(404, "账号不存在")
    payload = params if isinstance(params, dict) else {}
    rotator = getattr(runtime_state, "rotator", None)
    db = family.bindings.db
    target_ref = _audit_id(real_account_id, audit_target_id)

    if action == "toggle":
        enabled = payload.get("enabled")
        if type(enabled) is not bool:
            raise SelfImportError(400, "enabled 必须是布尔值")
        force = bool(payload.get("force", False))
        if not enabled and not force:
            active_slots = [s for s, paused in _bound_slots_for(db, real_account_id) if not paused]
            if active_slots:
                slots_str = "、".join(str(s) for s in active_slots)
                raise SelfImportError(
                    409,
                    f"该账号正在为未暂停槽位（{slots_str}）提供服务，停用前请先暂停线路或显式确认强制停用",
                )
        updated = family.service.toggle_account_enabled(real_account_id, enabled)
        if updated is None:
            raise SelfImportError(404, "账号不存在")
        record_audit(
            db,
            actor=actor,
            action="account_toggle",
            target_type="account",
            target_id=target_ref,
            detail={"enabled": enabled, "force": force},
        )
        return {"ok": True, "action": action, "enabled": bool(updated.enabled)}

    if action == "tier":
        auto = bool(payload.get("auto", False))
        new_tier: str | None = None
        if auto:
            auth_path = family.service.get_account_auth_path(real_account_id)
            if not auth_path or not auth_path.is_file():
                raise SelfImportError(409, "账号缺少本地凭据文件，无法自动识别等级")
            from aistudio_api.infrastructure.account.cookie_parser import (
                load_cookies_from_auth_file,
                probe_account_benefit_tier,
            )

            cookies = load_cookies_from_auth_file(auth_path)
            if not cookies:
                raise SelfImportError(409, "无法读取本地凭据文件")
            fn = probe_tier or probe_account_benefit_tier
            try:
                probed = await asyncio.wait_for(
                    fn(cookies, auth_user=getattr(account, "auth_user", "0") or "0", default=None),
                    timeout=TIER_PROBE_TIMEOUT_SECONDS,
                )
            except Exception as exc:
                raise SelfImportError(502, "自动识别订阅等级失败，请稍后重试") from exc
            if not isinstance(probed, str) or probed not in VALID_TIERS:
                raise SelfImportError(502, "未识别到有效的订阅等级")
            new_tier = probed
        else:
            raw_tier = _normalize_tier_input(payload.get("tier"))
            if not raw_tier:
                raise SelfImportError(400, "请指定有效的订阅等级或开启 auto")
            new_tier = raw_tier
        ok = family.service.update_account_tier(real_account_id, new_tier)
        if not ok:
            raise SelfImportError(404, "账号不存在")
        record_audit(
            db,
            actor=actor,
            action="account_tier",
            target_type="account",
            target_id=target_ref,
            detail={"tier": new_tier, "auto": auto},
        )
        return {"ok": True, "action": action, "tier": new_tier}

    if action == "notes":
        clean = _clean_notes(payload.get("notes"))
        updated = family.service.update_account_notes(real_account_id, clean)
        if updated is None:
            raise SelfImportError(404, "账号不存在")
        record_audit(
            db,
            actor=actor,
            action="account_notes",
            target_type="account",
            target_id=target_ref,
            detail={"length": len(clean)},
        )
        return {"ok": True, "action": action, "notes": clean}

    if action == "clear_cooldown":
        clear_expired = bool(payload.get("clear_expired", False))
        if rotator is not None:
            if clear_expired:
                clear_exp = getattr(rotator, "clear_session_expired", None)
                if callable(clear_exp):
                    clear_exp(real_account_id)
                stats = rotator.get_account_stats(real_account_id)
                if stats is not None:
                    stats.session_expired = False
                clear_auth = getattr(rotator, "clear_auth_errors", None)
                if callable(clear_auth):
                    clear_auth(real_account_id)
            rotator.clear_cooldown(real_account_id)
        record_audit(
            db,
            actor=actor,
            action="account_clear_cooldown",
            target_type="account",
            target_id=target_ref,
            detail={"clear_expired": clear_expired},
        )
        return {"ok": True, "action": action, "clear_expired": clear_expired}

    if action == "rotate":
        clients = getattr(family, "clients", None) or {}
        client = clients.get(real_account_id)
        session = getattr(client, "session", None) if client is not None else None
        if session is None:
            record_audit(
                db,
                actor=actor,
                action="account_rotate",
                target_type="account",
                target_id=target_ref,
                detail={"skipped": "no_active_session"},
            )
            return {
                "ok": False,
                "action": action,
                "message": "该账号暂无活跃内存会话，请先使用或通过『快速续期』更新凭据",
            }
        res = await family.service.rotate_account_cookies(real_account_id, session=session)
        ok = bool(res.get("ok")) if isinstance(res, dict) else False
        record_audit(
            db,
            actor=actor,
            action="account_rotate",
            target_type="account",
            target_id=target_ref,
            detail={"ok": ok, "status": res.get("status") if isinstance(res, dict) else 0},
            outcome="ok" if ok else "error",
        )
        return {
            "ok": ok,
            "action": action,
            "status": res.get("status", 0) if isinstance(res, dict) else 0,
            "message": "Cookie 轮换成功" if ok else "Cookie 轮换未成功，请检查登录态",
        }

    if action == "delete":
        bound = _bound_slots_for(db, real_account_id)
        if bound:
            slots_str = "、".join(str(s) for s, _ in bound)
            raise SelfImportError(
                409, f"该账号仍绑定在槽位 {slots_str} 上，请先解绑后再删除"
            )
        deleted = family.service.delete_account(real_account_id)
        if not deleted:
            raise SelfImportError(404, "账号不存在")
        if rotator is not None and callable(getattr(rotator, "remove_account", None)):
            rotator.remove_account(real_account_id)
        record_audit(
            db,
            actor=actor,
            action="account_delete",
            target_type="account",
            target_id=target_ref,
            detail={"deleted": True},
        )
        return {"ok": True, "action": action, "deleted": True}

    raise SelfImportError(400, "不支持的账号操作")
