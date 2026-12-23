"""Gateway-authenticated family members and New API channel rules."""

import re
import secrets

from fastapi import HTTPException, Request

from .profile import capacity, testing

HEADER = "X-Family-Member"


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
