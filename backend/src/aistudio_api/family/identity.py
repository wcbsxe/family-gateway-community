"""Gateway-authenticated family members and New API channel rules."""

import hashlib
import hmac
import re
import secrets
import time

from fastapi import HTTPException, Request

from .profile import capacity, testing

HEADER = "X-Family-Member"
POOL_HEADER = "X-Family-Pool"
POOL_SIG_VERSION = "v1"
POOL_MAX_SKEW_SECONDS = 60
_POOL_HEADER_RE = re.compile(r"^v1\.([1-9][0-9]{8,12})\.([0-9a-f]{64})$")


def sign_pool_bypass(channel_key: str, member: int, ts: int | None = None) -> str:
    """Sign a per-request shared-pool bypass marker bound to (channel_key, member, ts)."""
    if not channel_key or type(member) is not int or member <= 0:
        raise ValueError("invalid pool signature inputs")
    eff_ts = int(time.time()) if ts is None else int(ts)
    msg = f"pool:{POOL_SIG_VERSION}:{member}:{eff_ts}".encode("utf-8")
    digest = hmac.new(channel_key.encode("utf-8"), msg, hashlib.sha256).hexdigest()
    return f"{POOL_SIG_VERSION}.{eff_ts}.{digest}"


def verify_pool_bypass(
    request: Request,
    channel_key: str,
    member: int,
    *,
    now: float | None = None,
) -> bool:
    """Fail-safe verification for X-Family-Pool. Returns False on any missing/invalid marker."""
    if not channel_key or type(member) is not int or member <= 0:
        return False
    values = request.headers.getlist(POOL_HEADER)
    if len(values) != 1:
        return False
    raw = values[0].strip()
    match = _POOL_HEADER_RE.fullmatch(raw)
    if not match:
        return False
    ts = int(match.group(1))
    provided = match.group(2)
    eff_now = time.time() if now is None else float(now)
    if abs(eff_now - ts) > POOL_MAX_SKEW_SECONDS:
        return False
    expected = sign_pool_bypass(channel_key, member, ts).rsplit(".", 1)[1]
    return secrets.compare_digest(expected, provided)


def member_id(request: Request, channel_key: str) -> int:
    keys = request.headers.getlist("x-goog-api-key")
    if (
        not channel_key
        or len(keys) != 1
        or not secrets.compare_digest(keys[0].encode(), channel_key.encode())
    ):
        raise HTTPException(401, "家庭组渠道认证失败")
    values = request.headers.getlist(HEADER)
    if (
        len(values) != 1
        or not re.fullmatch(r"[1-9][0-9]{0,18}", values[0])
        or int(values[0]) >= 2**63
        or (not testing() and values[0] == "1")
    ):
        raise HTTPException(403, "未识别家庭组成员，请联系管理员")
    return int(values[0])


def channel_rules(members: list[int]) -> list[dict[str, object]]:
    """Append once to the original channel operations, never to a prior generated set."""
    if (
        len(members) > capacity()
        or (not testing() and 1 in members)
        or len(set(members)) != len(members)
        or any(type(m) is not int or not 0 < m < 2**63 for m in members)
    ):
        raise ValueError("invalid member list")
    rules: list[dict[str, object]] = [
        {"mode": "delete", "path": "user_id"},
        {"mode": "set_header", "path": HEADER, "value": "unbound"},
    ]
    rules.extend(
        {
            "mode": "set_header",
            "path": HEADER,
            "value": str(m),
            "conditions": [{"path": "user_id", "mode": "full", "value": m}],
        }
        for m in members
    )
    return rules
