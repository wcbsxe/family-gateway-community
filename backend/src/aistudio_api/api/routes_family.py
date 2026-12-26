"""Internal family reporting, isolated from generation and upstream sessions."""

import asyncio
import hashlib
import hmac
import os
import sqlite3
import time
from dataclasses import asdict
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from aistudio_api.family.admin import health, ready
from aistudio_api.family.bindings import Unavailable
from aistudio_api.family.identity import member_id
from aistudio_api.family.prefs import (
    MAX_INJECT_TEXT_CHARS,
    member_prefs_payload,
    set_group_prefs,
    set_member_prefs,
)
from aistudio_api.family.self_import import (
    MAX_COOKIES_TEXT_CHARS,
    RENEW_TOTAL_BUDGET_SECONDS,
    SelfImportError,
    renew_member_cookies,
    renew_slot_cookies,
)
from aistudio_api.family.usage_summary import usage_summary

from .routes_family_admin import Change, dashboard, update
from .state import runtime_state

router = APIRouter(include_in_schema=False)


class SelfCookies(BaseModel):
    cookies: str = Field(..., min_length=1, max_length=MAX_COOKIES_TEXT_CHARS)
    budget_ms: int | None = Field(default=None, ge=500, le=30000)


class MemberPrefsInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    retry_mode: Literal["off", "safe", "aggressive"]
    inject_enabled: bool
    inject_position: Literal["user_tail", "system_suffix", "system_prefix"]
    inject_text: str = Field(default="", max_length=MAX_INJECT_TEXT_CHARS)
    inject_skip_non_stream: bool = True


class GroupPrefsInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    retry_enabled: bool
    inject_enabled: bool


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


@router.get("/api/family/control")
async def overview(request: Request, response: Response):
    key = _bridge(request)
    data = await dashboard(request, response)
    for account in data["accounts"]:
        account.pop("name")
        account["id"] = _alias(key, account["id"])
    for row in data["lines"]:
        row.pop("member")
        row["account"] = _alias(key, row["account"])
    return data


@router.post("/api/family/control/prefs")
async def admin_update_group_prefs(
    payload: GroupPrefsInput, request: Request, response: Response
):
    _bridge(request)
    family = getattr(request.app.state, "family", None)
    if not family:
        raise HTTPException(404, "接口不可用")
    response.headers["Cache-Control"] = "private, no-store"
    try:
        gp = set_group_prefs(
            family.bindings.db,
            retry_enabled=payload.retry_enabled,
            inject_enabled=payload.inject_enabled,
        )
        return {
            "ok": True,
            "group_prefs": {
                "retry_enabled": gp.retry_enabled,
                "inject_enabled": gp.inject_enabled,
            },
        }
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "偏好配置暂不可用") from exc


@router.post("/api/family/control/{slot}")
async def signed_change(slot: int, cmd: Change, request: Request, response: Response):
    key = _bridge(request)
    if cmd.action == "bind":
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
    family = getattr(request.app.state, "family", None)
    if not family:
        raise HTTPException(404, "接口不可用")
    if not 1 <= slot <= family.bindings.capacity:
        raise HTTPException(400, "槽位编号无效")
    response.headers["Cache-Control"] = "private, no-store"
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
            path = Path(
                family.bindings.db.execute("PRAGMA database_list").fetchone()[2]
            )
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
            )
            return member_prefs_payload(family.bindings.db, member)
    except Unavailable as exc:
        raise HTTPException(403, "成员未绑定或线路已暂停") from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except (sqlite3.Error, OSError) as exc:
        raise HTTPException(503, "偏好配置暂不可用") from exc
