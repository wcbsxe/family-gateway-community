"""Local web administrator only. No client keys or account credentials in responses."""

import asyncio
from dataclasses import asdict
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict

from aistudio_api.config import settings
from aistudio_api.family.admin import change, health, lines, ready, snapshot

from .state import runtime_state

router = APIRouter(prefix="/api/family-admin", include_in_schema=False)


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    action: Literal["bind", "pause", "resume", "initial_bind", "unbind"]
    version: int = 0
    paused: bool
    account: str = ""
    shared: bool = False
    member: int = 0


def local(request: Request, response: Response):
    family = getattr(request.app.state, "family", None)
    if (
        not family
        or not settings.auth_enabled
        or not request.client
        or request.client.host not in ("127.0.0.1", "::1")
    ):
        raise HTTPException(404, "管理接口未启用")
    if request.query_params or request.headers.get("sec-fetch-site", "none") not in (
        "same-origin",
        "none",
    ):
        raise HTTPException(403, "仅限本机管理页面")
    response.headers["Cache-Control"] = "private, no-store"
    return family


@router.get("")
async def dashboard(request: Request, response: Response):
    family = local(request, response)
    b = family.bindings
    path = Path(b.db.execute("PRAGMA database_list").fetchone()[2])
    accounts = []
    daily = {}
    for a in family.service.list_accounts():
        stats = (
            runtime_state.rotator.get_account_stats(a.id)
            if runtime_state.rotator
            else None
        )
        has_file = ready(family.service, a)
        accounts.append(
            {
                "id": a.id,
                "name": a.name,
                "tier": a.tier,
                "enabled": a.enabled,
                "ready": has_file,
                "health": health(b.db, a, stats, has_file),
            }
        )
        if stats:
            daily[a.id] = {k: asdict(v) for k, v in stats.daily_models.items()}
    try:
        data = await asyncio.to_thread(snapshot, path, lines(b), accounts, daily)
        return {**data, "allow_shared": b.allow_shared, "capacity": b.capacity}
    except ValueError as exc:
        raise HTTPException(409, "配置或绑定已变化，请刷新") from exc


@router.post("/{slot}")
async def update(slot: int, cmd: Change, request: Request, response: Response):
    family = local(request, response)
    try:
        await change(family, slot, cmd)
    except TimeoutError as exc:
        raise HTTPException(409, "等待超过两分钟，已保留原绑定") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {"success": True}
