"""Request-local account selection for the optional family gateway."""

import asyncio
import os
from collections.abc import AsyncIterator
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from fastapi import HTTPException, Request

from aistudio_api.config import settings
from aistudio_api.infrastructure.account.cookie_parser import normalize_benefit_tier
from aistudio_api.infrastructure.gateway.client import AIStudioClient
from aistudio_api.infrastructure.gateway.session import SessionContext

from .bindings import Binding, Bindings, Unavailable
from .identity import member_id, verify_pool_bypass
from .prefs import current_pool_request
from .profile import testing
from .usage import Usage, current_usage

if TYPE_CHECKING:
    from aistudio_api.application.account_service import AccountService


@dataclass(frozen=True)
class Route:
    binding: Binding
    client: AIStudioClient
    ctx: SessionContext
    pool_request: bool = False

    def checked_context(self, service: "AccountService | None") -> SessionContext:
        aid = self.binding.account
        account = service.get_account(aid) if service else None
        if (
            not service
            or not account
            or not account.enabled
            or not self.ctx.cookies
            or self.ctx.auth_user != account.auth_user
            or self.ctx.tier != normalize_benefit_tier(account.tier)
            or not service.is_cookie_generation_current(aid, self.ctx.cookie_id)
        ):
            raise HTTPException(503, "绑定账号不可用或凭据已更新，请稍后重试")
        return self.ctx


current: ContextVar[Route | None] = ContextVar("family_route", default=None)


class Family:
    def __init__(self, path: Path, key: str, service: "AccountService"):
        if not key:
            raise ValueError("missing family channel key")
        self.key = key
        self.service = service
        self.bindings = Bindings(path)
        with self.bindings.db as db:
            db.execute("UPDATE attempts SET state='unknown' WHERE state='pending'")
            db.execute("UPDATE requests SET state='interrupted' WHERE state='open'")
        self.clients: dict[str, AIStudioClient] = {}
        self.locks: dict[str, asyncio.Lock] = {}

    async def route(self, binding: Binding) -> Route:
        aid = binding.account
        async with self.locks.setdefault(aid, asyncio.Lock()):
            account = self.service.get_account(aid)
            path = (
                self.service.get_account_auth_path(aid)
                if account and account.enabled
                else None
            )
            if not path or path.parent.name != aid or not path.is_file():
                raise HTTPException(503, "绑定账号未就绪，请联系管理员")
            if aid not in self.clients:
                self.clients[aid] = AIStudioClient()
            client = self.clients[aid]
            session = client.session
            ctx = session.active_context
            if (
                not ctx
                or ctx.auth_file != str(path)
                or ctx.cookie_id != (account.cookie_id or "")
                or ctx.tier != normalize_benefit_tier(account.tier)
                or ctx.auth_user != account.auth_user
                or not ctx.cookies
            ):
                ctx = await session.transition_to_account(str(path), force_refresh=True)
            if ctx.auth_file != str(path):
                raise HTTPException(503, "绑定账号会话不匹配")
            route = Route(binding, client, ctx)
            route.checked_context(self.service)
            return route

    async def close(self) -> None:
        self.bindings.close()
        await asyncio.gather(*(client.close() for client in self.clients.values()))


def configured_family(service: "AccountService") -> Family | None:
    path = os.getenv("AISTUDIO_FAMILY_DB")
    key = os.getenv("AISTUDIO_FAMILY_CHANNEL_KEY", "")
    if not path and not key:
        if "FAMILY_PROFILE" in os.environ:
            raise ValueError("explicit family profile requires database and channel key")
        return None
    if not path or not Path(path).is_file():
        raise ValueError("pre-provision a family database before enabling routing")
    if not testing() and not (settings.web_password or "").strip():
        raise ValueError("production requires AISTUDIO_WEB_PASSWORD")
    return Family(Path(path), key, service)


async def bind_request(request: Request) -> AsyncIterator[None]:
    family: Family | None = getattr(request.app.state, "family", None)
    if family is None:
        yield
        return
    if request.scope["endpoint"].__name__ not in {
        "generate_content",
        "stream_generate_content",
        "count_tokens",
        "create_decision",
    }:
        raise HTTPException(403, "该接口暂未支持家庭组隔离")
    member = member_id(request, family.key)
    is_pool = verify_pool_bypass(request, family.key, member)
    try:
        with family.bindings.acquire(member) as binding:
            route = await family.route(binding)
            if is_pool:
                route = Route(route.binding, route.client, route.ctx, pool_request=True)
            token = current.set(route)
            pool_token = current_pool_request.set(is_pool)
            usage = Usage(family.bindings.db, binding.version)
            usage_token = current_usage.set(usage)
            try:
                yield
            finally:
                current_usage.reset(usage_token)
                current_pool_request.reset(pool_token)
                current.reset(token)
                usage.close()
    except Unavailable as exc:
        raise HTTPException(403, "成员未绑定或线路已暂停，请联系管理员") from exc
