"""Internal family reporting, isolated from generation and upstream sessions."""

import asyncio
import hashlib
import hmac
import os
import sqlite3
import time
from dataclasses import asdict
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from aistudio_api.family.admin import health, ready
from aistudio_api.family.audit import query_audit, record_audit
from aistudio_api.family.bindings import Unavailable
from aistudio_api.family.diagnostics import (
    binding_history,
    group_analytics,
    quota_pools_info,
    recent_requests,
)
from aistudio_api.family.identity import member_id
from aistudio_api.family.manage import (
    execute_account_action,
    import_new_account,
    mask_email,
    serialize_account,
)
from aistudio_api.family.prefs import (
    MAX_INJECT_TEXT_CHARS,
    member_prefs_payload,
    set_group_prefs,
    set_member_prefs,
)
from aistudio_api.family.profile import testing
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
from aistudio_api.family.self_import import (
    MAX_COOKIES_TEXT_CHARS,
    RENEW_TOTAL_BUDGET_SECONDS,
    SelfImportError,
    renew_member_cookies,
    renew_slot_cookies,
)
from aistudio_api.family.usage_summary import ACTIVE_MODELS, usage_summary

from .routes_family_admin import Change, dashboard, update
from .state import runtime_state

router = APIRouter(include_in_schema=False)


class SelfCookies(BaseModel):
    cookies: str = Field(..., min_length=1, max_length=MAX_COOKIES_TEXT_CHARS)
    budget_ms: int | None = Field(default=None, ge=500, le=30000)


class AccountImportInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    cookies: str = Field(..., min_length=1, max_length=MAX_COOKIES_TEXT_CHARS)
    notes: str = Field(default="", max_length=200)
    tier: str | None = Field(default=None, max_length=32)
    auth_user: str = Field(default="0", max_length=8)
    budget_ms: int | None = Field(default=None, ge=500, le=30000)


class AccountActionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["toggle", "tier", "notes", "clear_cooldown", "rotate", "delete"]
    params: dict[str, Any] = Field(default_factory=dict)


class RegistryActionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal[
        "member_profile_upsert",
        "member_profile_delete",
        "node_upsert",
        "node_delete",
        "link_upsert",
        "link_delete",
        "layout_save",
        "topology_seed",
        "health_snapshot_import",
        "registry_import",
    ]
    data: dict[str, Any] = Field(default_factory=dict)


class MemberPrefsInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    retry_mode: Literal["off", "safe", "aggressive"]
    inject_enabled: bool
    inject_position: Literal["user_tail", "system_suffix", "system_prefix"]
    inject_text: str = Field(default="", max_length=MAX_INJECT_TEXT_CHARS)
    inject_skip_non_stream: bool = True
    first_token_redraw_enabled: bool | None = None
    auto_continue_enabled: bool | None = None


class GroupPrefsInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    retry_enabled: bool
    inject_enabled: bool
    first_token_redraw_enabled: bool | None = None
    auto_continue_enabled: bool | None = None


def _bridge(request: Request) -> bytes:
    directory = os.getenv("CREDENTIALS_DIRECTORY")
    if directory and request.client and request.client.host in ("127.0.0.1", "::1"):
        try:
            key = (Path(directory) / "family-control").read_bytes().strip()
        except OSError:
            key = b""
        supplied = request.headers.get("x-family-control", "").encode()
        if len(key) >= 32 and hmac.compare_digest(key, supplied):
            return key
    raise HTTPException(403, "管理认证失败")


def _alias(key: bytes, account: str) -> str:
    return hmac.new(key, account.encode(), hashlib.sha256).hexdigest()[:16]


def _family_db_path(family: Any) -> Path:
    return Path(family.bindings.db.execute("PRAGMA database_list").fetchone()[2])


def _require_family(request: Request, response: Response):
    family = getattr(request.app.state, "family", None)
    if not family:
        raise HTTPException(404, "接口不可用")
    response.headers["Cache-Control"] = "private, no-store"
    return family


@router.get("/api/family/control")
async def overview(request: Request, response: Response):
    key = _bridge(request)
    family = _require_family(request, response)
    raw_accounts = {a.id: a for a in family.service.list_accounts()}
    data = await dashboard(request, response)
    for account in data["accounts"]:
        real_id = account["id"]
        meta = raw_accounts.get(real_id)
        account.pop("name")
        account["id"] = _alias(key, real_id)
        account["email_masked"] = mask_email(getattr(meta, "email", None))
        account["notes"] = str(getattr(meta, "notes", "") or "")
        account["last_used"] = getattr(meta, "last_used", None) or ""
        account["auth_user"] = str(getattr(meta, "auth_user", "0") or "0")
    for row in data["lines"]:
        row.pop("member")
        row["account"] = _alias(key, row["account"])
    data["profile"] = "testing" if testing() else "production"
    data["active_models"] = list(ACTIVE_MODELS)
    return data


@router.get("/api/family/control/accounts")
async def admin_list_accounts(request: Request, response: Response):
    key = _bridge(request)
    family = _require_family(request, response)
    db = family.bindings.db
    bound_map: dict[str, list[int]] = {}
    for slot, account_id in db.execute(
        "SELECT slot, account FROM bindings WHERE ended_ns IS NULL ORDER BY slot"
    ).fetchall():
        bound_map.setdefault(str(account_id), []).append(int(slot))
    rotator = runtime_state.rotator
    items = [
        serialize_account(
            db,
            family.service,
            rotator,
            acc,
            bound_map.get(acc.id, []),
            _alias(key, acc.id),
        )
        for acc in family.service.list_accounts()
    ]
    return {
        "accounts": items,
        "profile": "testing" if testing() else "production",
        "allow_shared": family.bindings.allow_shared,
        "capacity": family.bindings.capacity,
    }


@router.post("/api/family/control/accounts/import")
async def admin_import_account(
    payload: AccountImportInput, request: Request, response: Response
):
    key = _bridge(request)
    family = _require_family(request, response)
    try:
        budget = (
            min(payload.budget_ms / 1000.0, 30.0)
            if payload.budget_ms is not None
            else 20.0
        )
        result = await import_new_account(
            family,
            runtime_state,
            payload.cookies,
            notes=payload.notes,
            tier=payload.tier,
            auth_user=payload.auth_user,
            budget_seconds=budget,
            actor="bridge",
        )
        result["id"] = _alias(key, result["id"])
        return {"ok": True, "account": result}
    except SelfImportError as exc:
        raise HTTPException(exc.status, exc.message) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "账号存储暂不可用，请稍后重试") from exc


@router.post("/api/family/control/accounts/{alias}/action")
async def admin_account_action(
    alias: str, payload: AccountActionInput, request: Request, response: Response
):
    key = _bridge(request)
    family = _require_family(request, response)
    accounts = family.service.list_accounts()
    matches = [a.id for a in accounts if _alias(key, a.id) == alias]
    if len(matches) != 1:
        raise HTTPException(404, "账号不存在或已变化")
    try:
        res = await execute_account_action(
            family,
            runtime_state,
            matches[0],
            payload.action,
            payload.params,
            actor="bridge",
            audit_target_id=alias,
        )
        return {**res, "id": alias}
    except SelfImportError as exc:
        raise HTTPException(exc.status, exc.message) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "账号存储暂不可用，请稍后重试") from exc


@router.get("/api/family/control/analytics")
async def admin_analytics(
    request: Request,
    response: Response,
    start_ms: int | None = None,
    end_ms: int | None = None,
    bucket: str = "auto",
):
    _bridge(request)
    family = _require_family(request, response)
    now_ms = time.time_ns() // 1_000_000
    eff_end = now_ms + 1 if end_ms is None else end_ms
    eff_start = max(0, eff_end - 24 * 3600 * 1000) if start_ms is None else start_ms
    try:
        path = _family_db_path(family)
        return await asyncio.to_thread(
            group_analytics,
            path,
            start_ms=eff_start,
            end_ms=eff_end,
            bucket=bucket,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "统计账本暂不可用") from exc


@router.get("/api/family/control/requests")
async def admin_requests(
    request: Request,
    response: Response,
    limit: int = 50,
    offset: int = 0,
    slot: int | None = None,
    model: str | None = None,
    state: str | None = None,
    outcome: str | None = None,
    start_ms: int | None = None,
    end_ms: int | None = None,
):
    _bridge(request)
    family = _require_family(request, response)
    try:
        path = _family_db_path(family)
        return await asyncio.to_thread(
            recent_requests,
            path,
            limit=limit,
            offset=offset,
            slot=slot,
            model=model,
            state=state,
            outcome=outcome,
            start_ms=start_ms,
            end_ms=end_ms,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "请求账本暂不可用") from exc


@router.get("/api/family/control/history")
async def admin_history(
    request: Request,
    response: Response,
    slot: int | None = None,
    limit: int = 50,
):
    key = _bridge(request)
    family = _require_family(request, response)
    try:
        path = _family_db_path(family)
        data = await asyncio.to_thread(binding_history, path, slot=slot, limit=limit)
        for item in data["bindings"]:
            item["account"] = _alias(key, item["account"])
        return data
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "历史记录暂不可用") from exc


@router.get("/api/family/control/audit")
async def admin_audit(
    request: Request,
    response: Response,
    limit: int = 50,
    offset: int = 0,
    action: str | None = None,
    target_type: str | None = None,
):
    _bridge(request)
    family = _require_family(request, response)
    try:
        path = _family_db_path(family)
        return await asyncio.to_thread(
            query_audit,
            path,
            limit=limit,
            offset=offset,
            action=action,
            target_type=target_type,
        )
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "审计日志暂不可用") from exc


@router.get("/api/family/control/channel-rules")
async def admin_channel_rules(request: Request, response: Response):
    _bridge(request)
    _require_family(request, response)
    return quota_pools_info()


@router.get("/api/family/control/registry")
async def admin_get_registry(
    request: Request, response: Response, include_infra: bool = True
):
    _bridge(request)
    family = _require_family(request, response)
    try:
        path = _family_db_path(family)
        return await asyncio.to_thread(read_registry, path, include_infra=include_infra)
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "台账存储暂不可用") from exc


@router.post("/api/family/control/registry")
async def admin_mutate_registry(
    payload: RegistryActionInput, request: Request, response: Response
):
    _bridge(request)
    family = _require_family(request, response)
    db = family.bindings.db
    data = payload.data
    act = payload.action
    try:
        if act == "member_profile_upsert":
            return {"ok": True, "item": upsert_member_profile(db, data, actor="bridge")}
        if act == "member_profile_delete":
            return {
                "ok": True,
                "deleted": delete_member_profile(
                    db, data.get("member_id"), actor="bridge"
                ),
            }
        if act == "node_upsert":
            return {"ok": True, "item": upsert_node(db, data, actor="bridge")}
        if act == "node_delete":
            return {
                "ok": True,
                "deleted": delete_node(db, data.get("id", ""), actor="bridge"),
            }
        if act == "link_upsert":
            return {"ok": True, "item": upsert_link(db, data, actor="bridge")}
        if act == "link_delete":
            return {
                "ok": True,
                "deleted": delete_link(db, data.get("id", ""), actor="bridge"),
            }
        if act == "layout_save":
            return {
                "ok": True,
                "updated": save_layout(
                    db, data.get("positions", []), actor="bridge"
                ),
            }
        if act == "topology_seed":
            return {
                "ok": True,
                **seed_default_topology(
                    db, force=bool(data.get("force", False)), actor="bridge"
                ),
            }
        if act == "health_snapshot_import":
            report = data.get("report") if isinstance(data.get("report"), dict) else data
            return {
                "ok": True,
                **import_health_snapshot(db, report, actor="bridge"),
            }
        if act == "registry_import":
            bundle = data.get("bundle") if isinstance(data.get("bundle"), dict) else data
            merge = bool(data.get("merge", True)) if "merge" in data else True
            return {
                "ok": True,
                **import_registry_bundle(db, bundle, merge=merge, actor="bridge"),
            }
        raise HTTPException(400, "不支持的台账操作")
    except (ValueError, TypeError) as exc:
        raise HTTPException(400, str(exc)) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "台账存储暂不可用") from exc


@router.post("/api/family/control/prefs")
async def admin_update_group_prefs(
    payload: GroupPrefsInput, request: Request, response: Response
):
    _bridge(request)
    family = _require_family(request, response)
    try:
        gp = set_group_prefs(
            family.bindings.db,
            retry_enabled=payload.retry_enabled,
            inject_enabled=payload.inject_enabled,
            first_token_redraw_enabled=payload.first_token_redraw_enabled,
            auto_continue_enabled=payload.auto_continue_enabled,
        )
        record_audit(
            family.bindings.db,
            actor="bridge",
            action="group_prefs_update",
            target_type="group_prefs",
            detail={
                "retry_enabled": gp.retry_enabled,
                "inject_enabled": gp.inject_enabled,
                "first_token_redraw_enabled": gp.first_token_redraw_enabled,
                "auto_continue_enabled": gp.auto_continue_enabled,
            },
        )
        return {
            "ok": True,
            "group_prefs": {
                "retry_enabled": gp.retry_enabled,
                "inject_enabled": gp.inject_enabled,
                "first_token_redraw_enabled": gp.first_token_redraw_enabled,
                "auto_continue_enabled": gp.auto_continue_enabled,
            },
        }
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "偏好配置暂不可用") from exc


@router.post("/api/family/control/{slot}")
async def signed_change(slot: int, cmd: Change, request: Request, response: Response):
    key = _bridge(request)
    if cmd.action in ("bind", "initial_bind"):
        accounts = request.app.state.family.service.list_accounts()
        matches = [a.id for a in accounts if _alias(key, a.id) == cmd.account]
        if len(matches) != 1:
            raise HTTPException(409, "账号已变化")
        cmd = cmd.model_copy(update={"account": matches[0]})
    return await update(slot, cmd, request, response)


@router.post("/api/family/control/{slot}/cookies")
async def admin_renew_slot_cookies(
    slot: int, payload: SelfCookies, request: Request, response: Response
):
    _bridge(request)
    family = _require_family(request, response)
    if not 1 <= slot <= family.bindings.capacity:
        raise HTTPException(400, "槽位编号无效")
    try:
        if payload.budget_ms is not None:
            return await renew_slot_cookies(
                family,
                runtime_state,
                slot,
                payload.cookies,
                budget_seconds=min(
                    payload.budget_ms / 1000.0, RENEW_TOTAL_BUDGET_SECONDS
                ),
            )
        return await renew_slot_cookies(
            family, runtime_state, slot, payload.cookies
        )
    except SelfImportError as exc:
        raise HTTPException(exc.status, exc.message) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "账号存储暂不可用，请稍后重试") from exc


@router.get("/api/family/me/usage")
async def my_usage(
    request: Request, response: Response, start_ms: int = 0, end_ms: int | None = None
):
    family = getattr(request.app.state, "family", None)
    if (
        not family
        or not request.client
        or request.client.host not in {"127.0.0.1", "::1"}
    ):
        raise HTTPException(404, "接口不可用")
    member = member_id(request, family.key)
    params = request.query_params
    if set(params) - {"start_ms", "end_ms"} or len(params.multi_items()) != len(params):
        raise HTTPException(400, "仅接受单个起止时间参数")
    now_ms = time.time_ns() // 1_000_000
    if end_ms is None:
        end_ms = now_ms + 1
    if not 0 <= start_ms < end_ms <= (2**63 - 1) // 1_000_000:
        raise HTTPException(400, "时间范围无效")
    response.headers["Cache-Control"] = "private, no-store"
    try:
        with family.bindings.acquire(member) as binding:
            path = _family_db_path(family)
            aid = binding.account
            service = runtime_state.account_service
            account = service.get_account(aid) if service else None
            rotator = runtime_state.rotator
            stats = rotator.get_account_stats(aid) if rotator else None
            status = health(family.bindings.db, account, stats, ready(service, account))
            daily = (
                {k: asdict(v) for k, v in stats.daily_models.items()} if stats else {}
            )
            summary = await asyncio.to_thread(
                usage_summary,
                path,
                member,
                start_ms,
                end_ms,
                quota_snapshot=(
                    now_ms,
                    {aid: account.tier} if account else {},
                    {aid: daily},
                ),
            )
            return {"binding": binding.version, "shared": binding.shared, "health": status, **summary}
    except Unavailable as exc:
        raise HTTPException(403, "成员未绑定或线路已暂停") from exc
    except (sqlite3.Error, OSError, ValueError, LookupError) as exc:
        raise HTTPException(503, "用量账本暂不可用") from exc


@router.post("/api/family/me/cookies")
async def renew_my_cookies(
    payload: SelfCookies, request: Request, response: Response
):
    family = getattr(request.app.state, "family", None)
    if (
        not family
        or not request.client
        or request.client.host not in {"127.0.0.1", "::1"}
    ):
        raise HTTPException(404, "接口不可用")
    member = member_id(request, family.key)
    response.headers["Cache-Control"] = "private, no-store"
    try:
        if payload.budget_ms is not None:
            return await renew_member_cookies(
                family,
                runtime_state,
                member,
                payload.cookies,
                budget_seconds=min(
                    payload.budget_ms / 1000.0, RENEW_TOTAL_BUDGET_SECONDS
                ),
            )
        return await renew_member_cookies(
            family, runtime_state, member, payload.cookies
        )
    except SelfImportError as exc:
        raise HTTPException(exc.status, exc.message) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "账号存储暂不可用，请稍后重试") from exc


@router.get("/api/family/me/prefs")
async def get_my_prefs(request: Request, response: Response):
    family = getattr(request.app.state, "family", None)
    if (
        not family
        or not request.client
        or request.client.host not in {"127.0.0.1", "::1"}
    ):
        raise HTTPException(404, "接口不可用")
    member = member_id(request, family.key)
    response.headers["Cache-Control"] = "private, no-store"
    try:
        with family.bindings.acquire(member):
            return member_prefs_payload(family.bindings.db, member)
    except Unavailable as exc:
        raise HTTPException(403, "成员未绑定或线路已暂停") from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "偏好配置暂不可用") from exc


@router.post("/api/family/me/prefs")
async def update_my_prefs(
    payload: MemberPrefsInput, request: Request, response: Response
):
    family = getattr(request.app.state, "family", None)
    if (
        not family
        or not request.client
        or request.client.host not in {"127.0.0.1", "::1"}
    ):
        raise HTTPException(404, "接口不可用")
    member = member_id(request, family.key)
    response.headers["Cache-Control"] = "private, no-store"
    try:
        with family.bindings.acquire(member):
            set_member_prefs(
                family.bindings.db,
                member,
                retry_mode=payload.retry_mode,
                inject_enabled=payload.inject_enabled,
                inject_position=payload.inject_position,
                inject_text=payload.inject_text,
                inject_skip_non_stream=payload.inject_skip_non_stream,
                first_token_redraw_enabled=payload.first_token_redraw_enabled,
                auto_continue_enabled=payload.auto_continue_enabled,
            )
            return member_prefs_payload(family.bindings.db, member)
    except Unavailable as exc:
        raise HTTPException(403, "成员未绑定或线路已暂停") from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "偏好配置暂不可用") from exc
