"""Member profile ledger & infrastructure topology registry stored in SQLite."""

from __future__ import annotations

import json
import math
import os
import re
import sqlite3
import time
from contextlib import closing
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from .audit import record_audit

_SLUG_RE = re.compile(r"^[a-zA-Z0-9._-]{1,64}$")
_SECRET_PATTERNS = (
    re.compile(r"-----BEGIN .*PRIVATE KEY-----", re.IGNORECASE),
    re.compile(r"\bsk-[a-zA-Z0-9_-]{20,}"),
    re.compile(r"SAPISID=", re.IGNORECASE),
    re.compile(r"__Secure-1PSID=", re.IGNORECASE),
    re.compile(r"__Secure-3PSID=", re.IGNORECASE),
)
_SENSITIVE_METRIC_KEYS = (
    "cookie",
    "token",
    "secret",
    "password",
    "email",
    "inject_text",
    "prompt",
    "content",
)

PROFILE_STATUSES = ("active", "paused", "pending", "retired")
NODE_CATEGORIES = (
    "entry",
    "gateway",
    "backend",
    "egress",
    "relay",
    "proxy",
    "client",
    "other",
)
BILLING_CYCLES = ("monthly", "quarterly", "yearly", "payg", "free")
GROUP_SCOPES = ("shared", "family01", "family02", "backup")
_GROUP_SCOPE_RE = re.compile(r"^family(?:0[1-9]|[1-9]\d)$")


def is_valid_group_scope(val: str) -> bool:
    return val in ("shared", "backup") or bool(_GROUP_SCOPE_RE.fullmatch(val))
NODE_STATUSES = ("online", "degraded", "offline", "standby", "maintenance")
LINK_PROTOCOLS = (
    "https",
    "http",
    "tcp",
    "wireguard",
    "unix_socket",
    "tunnel",
    "other",
)
LINK_STATUSES = ("active", "standby", "degraded", "down")

_MIN_POS, _MAX_POS = -4000.0, 8000.0
_MAX_BW_GB = 1_000_000.0


def _reject_secrets(value: Any, *, depth: int = 0) -> None:
    if depth > 10:
        raise ValueError("嵌套层级过深，拒绝写入台账")
    if isinstance(value, str):
        for pattern in _SECRET_PATTERNS:
            if pattern.search(value):
                raise ValueError("内容包含疑似敏感凭据，禁止写入台账")
    elif isinstance(value, dict):
        for k, v in value.items():
            _reject_secrets(k, depth=depth + 1)
            _reject_secrets(v, depth=depth + 1)
    elif isinstance(value, (list, tuple, set)):
        for item in value:
            _reject_secrets(item, depth=depth + 1)


def _clean_str(raw: Any, *, max_len: int, field_name: str, strip: bool = True) -> str:
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise TypeError(f"{field_name} 必须是字符串")
    if "\x00" in raw:
        raise ValueError(f"{field_name} 不能包含空字符")
    val = raw.strip() if strip else raw
    if len(val) > max_len:
        raise ValueError(f"{field_name} 长度不能超过 {max_len} 字符")
    _reject_secrets(val)
    return val


def _clean_slug(raw: Any, field_name: str = "id") -> str:
    val = _clean_str(raw, max_len=64, field_name=field_name)
    if not _SLUG_RE.fullmatch(val):
        raise ValueError(f"{field_name} 格式无效，仅允许字母、数字、点、下划线和短横线")
    return val


def _clean_str_list(
    raw: Any, *, max_items: int, max_item_len: int, field_name: str
) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise TypeError(f"{field_name} 必须是字符串数组")
    out: list[str] = []
    for item in raw:
        s = _clean_str(item, max_len=max_item_len, field_name=field_name)
        if s and s not in out:
            out.append(s)
    if len(out) > max_items:
        raise ValueError(f"{field_name} 最多包含 {max_items} 项")
    return out


def _clean_float(
    raw: Any, *, min_val: float, max_val: float, allow_none: bool, field_name: str
) -> float | None:
    if raw is None:
        if allow_none:
            return None
        raise ValueError(f"{field_name} 不能为空")
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise TypeError(f"{field_name} 必须是数字")
    val = float(raw)
    if not math.isfinite(val) or not (min_val <= val <= max_val):
        raise ValueError(f"{field_name} 超出允许范围")
    return val


def _clean_metrics(raw: Any) -> dict[str, Any]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise TypeError("metrics 必须是对象")
    cleaned: dict[str, Any] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or len(k) > 64:
            raise ValueError("metrics 键名无效")
        low = k.lower()
        if any(part in low for part in _SENSITIVE_METRIC_KEYS):
            raise ValueError("metrics 包含禁止字段")
        _reject_secrets(k)
        if isinstance(v, (bool, int, float, str)) or v is None:
            if isinstance(v, float) and not math.isfinite(v):
                continue
            if isinstance(v, str):
                _reject_secrets(v)
                cleaned[k] = v[:128]
            else:
                cleaned[k] = v
        elif isinstance(v, dict):
            nested: dict[str, Any] = {}
            for nk, nv in list(v.items())[:32]:
                if not isinstance(nk, str) or len(nk) > 64:
                    continue
                if any(part in nk.lower() for part in _SENSITIVE_METRIC_KEYS):
                    raise ValueError("metrics 包含禁止字段")
                _reject_secrets(nk)
                if isinstance(nv, (bool, int, float, str)) or nv is None:
                    if isinstance(nv, float) and not math.isfinite(nv):
                        continue
                    if isinstance(nv, str):
                        _reject_secrets(nv)
                        nested[nk] = nv[:128]
                    else:
                        nested[nk] = nv
            cleaned[k] = nested
        else:
            raise ValueError("metrics 仅支持标量或单层映射")
    encoded = json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"))
    if len(encoded.encode("utf-8")) > 4096:
        raise ValueError("metrics 序列化大小超过 4KB 限制")
    return cleaned


def _has_table(db: sqlite3.Connection, name: str) -> bool:
    return (
        db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
        ).fetchone()
        is not None
    )


def _row_to_profile(row: tuple[Any, ...]) -> dict[str, Any]:
    (
        member_id,
        slot,
        display_name,
        contact,
        client_app,
        tier_label,
        status,
        joined_at,
        renewal_date,
        quota_note,
        tags_json,
        notes,
        updated_ns,
    ) = row
    try:
        tags = json.loads(tags_json) if tags_json else []
        if not isinstance(tags, list):
            tags = []
    except (TypeError, ValueError):
        tags = []
    return {
        "member_id": int(member_id),
        "slot": int(slot) if slot is not None else None,
        "display_name": display_name,
        "contact": contact,
        "client_app": client_app,
        "tier_label": tier_label,
        "status": status,
        "joined_at": joined_at,
        "renewal_date": renewal_date,
        "quota_note": quota_note,
        "tags": [str(t) for t in tags],
        "notes": notes,
        "updated_ms": int(updated_ns) // 1_000_000 if updated_ns else 0,
    }


def _clean_http_url(value: Any, field_name: str = "provider_url") -> str:
    text = _clean_str(value, max_len=300, field_name=field_name)
    if not text:
        return ""
    if any(c.isspace() for c in text):
        raise ValueError("服务商网址不能包含空白字符")
    parsed = urlparse(text)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or "@" in parsed.netloc:
        raise ValueError("服务商网址仅支持 http:// 或 https://，且不能包含账号密码")
    return text


def _row_to_node(row: tuple[Any, ...]) -> dict[str, Any]:
    (
        node_id,
        name,
        category,
        role,
        ssh_alias,
        provider,
        region,
        endpoint_label,
        spec_cpu,
        spec_ram,
        spec_disk,
        bandwidth_limit_gb,
        bandwidth_used_gb,
        billing_cycle,
        cost_label,
        expire_date,
        services_json,
        group_scope,
        status,
        pos_x,
        pos_y,
        metrics_json,
        notes,
        updated_ns,
        *rest,
    ) = row
    provider_url = str(rest[0] or "") if rest else ""
    try:
        services = json.loads(services_json) if services_json else []
        if not isinstance(services, list):
            services = []
    except (TypeError, ValueError):
        services = []
    try:
        metrics = json.loads(metrics_json) if metrics_json else {}
        if not isinstance(metrics, dict):
            metrics = {}
    except (TypeError, ValueError):
        metrics = {}
    return {
        "id": node_id,
        "name": name,
        "category": category,
        "role": role,
        "ssh_alias": ssh_alias,
        "provider": provider,
        "provider_url": provider_url,
        "region": region,
        "endpoint_label": endpoint_label,
        "spec_cpu": spec_cpu,
        "spec_ram": spec_ram,
        "spec_disk": spec_disk,
        "bandwidth_limit_gb": bandwidth_limit_gb,
        "bandwidth_used_gb": bandwidth_used_gb,
        "billing_cycle": billing_cycle,
        "cost_label": cost_label,
        "expire_date": expire_date,
        "services": [str(s) for s in services],
        "group_scope": group_scope,
        "status": status,
        "pos_x": float(pos_x),
        "pos_y": float(pos_y),
        "metrics": metrics,
        "notes": notes,
        "updated_ms": int(updated_ns) // 1_000_000 if updated_ns else 0,
    }


def _row_to_link(row: tuple[Any, ...]) -> dict[str, Any]:
    (
        link_id,
        source_id,
        target_id,
        label,
        protocol,
        status,
        animated,
        notes,
        updated_ns,
    ) = row
    return {
        "id": link_id,
        "source_id": source_id,
        "target_id": target_id,
        "label": label,
        "protocol": protocol,
        "status": status,
        "animated": bool(animated),
        "notes": notes,
        "updated_ms": int(updated_ns) // 1_000_000 if updated_ns else 0,
    }


def read_registry(path: Path, *, include_infra: bool = True) -> dict[str, Any]:
    """Read member profiles and optional infrastructure topology in one ro snapshot."""
    with closing(
        sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)
    ) as db:
        db.execute("BEGIN")
        profiles: list[dict[str, Any]] = []
        nodes: list[dict[str, Any]] = []
        links: list[dict[str, Any]] = []

        if _has_table(db, "member_profiles"):
            rows = db.execute(
                """SELECT member_id, slot, display_name, contact, client_app, tier_label,
                          status, joined_at, renewal_date, quota_note, tags_json, notes, updated_ns
                   FROM member_profiles
                   ORDER BY COALESCE(slot, 999), member_id"""
            ).fetchall()
            profiles = [_row_to_profile(r) for r in rows]

        if include_infra and _has_table(db, "infra_nodes"):
            node_cols = {row[1] for row in db.execute("PRAGMA table_info(infra_nodes)")}
            url_col = "provider_url" if "provider_url" in node_cols else "''"
            rows = db.execute(
                f"""SELECT id, name, category, role, ssh_alias, provider, region, endpoint_label,
                           spec_cpu, spec_ram, spec_disk, bandwidth_limit_gb, bandwidth_used_gb,
                           billing_cycle, cost_label, expire_date, services_json, group_scope,
                           status, pos_x, pos_y, metrics_json, notes, updated_ns, {url_col}
                    FROM infra_nodes
                    ORDER BY pos_x, pos_y, id"""
            ).fetchall()
            nodes = [_row_to_node(r) for r in rows]

        if include_infra and _has_table(db, "infra_links"):
            rows = db.execute(
                """SELECT id, source_id, target_id, label, protocol, status, animated, notes, updated_ns
                   FROM infra_links
                   ORDER BY id"""
            ).fetchall()
            links = [_row_to_link(r) for r in rows]

        health_meta: dict[str, Any] = {
            "checked_at": "",
            "public": [],
            "updated_ms": 0,
        }
        if include_infra and _has_table(db, "infra_health_meta"):
            hm_row = db.execute(
                "SELECT checked_at, public_json, updated_ns FROM infra_health_meta WHERE id=1"
            ).fetchone()
            if hm_row:
                raw_checked, raw_pub, raw_upd = hm_row
                try:
                    pub_list = json.loads(raw_pub) if raw_pub else []
                    if not isinstance(pub_list, list):
                        pub_list = []
                except (TypeError, ValueError):
                    pub_list = []
                health_meta = {
                    "checked_at": str(raw_checked or ""),
                    "public": pub_list,
                    "updated_ms": int(raw_upd) // 1_000_000 if raw_upd else 0,
                }

    return {
        "member_profiles": profiles,
        "nodes": nodes,
        "links": links,
        "health_meta": health_meta,
    }


def _validate_member_profile(data: dict[str, Any]) -> tuple[Any, ...]:
    if not isinstance(data, dict):
        raise TypeError("成员档案参数无效")
    _reject_secrets(data)
    member_id = data.get("member_id")
    if type(member_id) is not int or not (0 < member_id < 2**63):
        raise ValueError("member_id 必须是正整数")
    slot = data.get("slot")
    if slot is not None and (type(slot) is not int or not (1 <= slot <= 10)):
        raise ValueError("slot 必须是 1..10 的整数或空")
    status = str(data.get("status") or "active")
    if status not in PROFILE_STATUSES:
        raise ValueError("成员状态无效")
    tags = _clean_str_list(data.get("tags"), max_items=12, max_item_len=24, field_name="tags")
    now_ns = time.time_ns()
    return (
        member_id,
        slot,
        _clean_str(data.get("display_name"), max_len=64, field_name="display_name"),
        _clean_str(data.get("contact"), max_len=128, field_name="contact"),
        _clean_str(data.get("client_app"), max_len=64, field_name="client_app"),
        _clean_str(data.get("tier_label", "正式成员") or "正式成员", max_len=32, field_name="tier_label"),
        status,
        _clean_str(data.get("joined_at"), max_len=32, field_name="joined_at"),
        _clean_str(data.get("renewal_date"), max_len=32, field_name="renewal_date"),
        _clean_str(data.get("quota_note"), max_len=200, field_name="quota_note"),
        json.dumps(tags, ensure_ascii=False, separators=(",", ":")),
        _clean_str(data.get("notes"), max_len=1000, field_name="notes", strip=False),
        now_ns,
    )


_UPSERT_PROFILE_SQL = """
INSERT INTO member_profiles(
    member_id, slot, display_name, contact, client_app, tier_label,
    status, joined_at, renewal_date, quota_note, tags_json, notes, updated_ns
) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(member_id) DO UPDATE SET
    slot=excluded.slot,
    display_name=excluded.display_name,
    contact=excluded.contact,
    client_app=excluded.client_app,
    tier_label=excluded.tier_label,
    status=excluded.status,
    joined_at=excluded.joined_at,
    renewal_date=excluded.renewal_date,
    quota_note=excluded.quota_note,
    tags_json=excluded.tags_json,
    notes=excluded.notes,
    updated_ns=excluded.updated_ns
"""


def upsert_member_profile(
    db: sqlite3.Connection, data: dict[str, Any], *, actor: str = "admin"
) -> dict[str, Any]:
    row = _validate_member_profile(data)
    with db:
        db.execute(_UPSERT_PROFILE_SQL, row)
    record_audit(
        db,
        actor=actor,
        action="member_profile_upsert",
        target_type="member_profile",
        target_id=f"slot:{row[1]}" if row[1] is not None else "unassigned",
        detail={"slot": row[1], "status": row[6], "tier_label": row[5]},
    )
    return _row_to_profile(row)


def delete_member_profile(
    db: sqlite3.Connection, member_id: int, *, actor: str = "admin"
) -> bool:
    if type(member_id) is not int or not (0 < member_id < 2**63):
        raise ValueError("member_id 必须是正整数")
    with db:
        cur = db.execute("DELETE FROM member_profiles WHERE member_id=?", (member_id,))
        deleted = cur.rowcount > 0
    if deleted:
        record_audit(
            db,
            actor=actor,
            action="member_profile_delete",
            target_type="member_profile",
            target_id="",
            detail={"deleted": True},
        )
    return deleted


def _validate_node(data: dict[str, Any]) -> tuple[Any, ...]:
    if not isinstance(data, dict):
        raise TypeError("节点参数无效")
    _reject_secrets(data)
    node_id = _clean_slug(data.get("id"), "node.id")
    name = _clean_str(data.get("name"), max_len=80, field_name="name")
    if not name:
        raise ValueError("节点名称不能为空")
    category = str(data.get("category") or "other")
    if category not in NODE_CATEGORIES:
        raise ValueError("节点分类无效")
    billing_cycle = str(data.get("billing_cycle") or "monthly")
    if billing_cycle not in BILLING_CYCLES:
        raise ValueError("计费周期无效")
    group_scope = str(data.get("group_scope") or "shared")
    if not is_valid_group_scope(group_scope):
        raise ValueError("分组范围无效，仅允许 shared、backup 或 family01–family99")
    status = str(data.get("status") or "online")
    if status not in NODE_STATUSES:
        raise ValueError("节点状态无效")
    services = _clean_str_list(
        data.get("services"), max_items=20, max_item_len=64, field_name="services"
    )
    metrics = _clean_metrics(data.get("metrics"))
    bw_limit = _clean_float(
        data.get("bandwidth_limit_gb"),
        min_val=0.0,
        max_val=_MAX_BW_GB,
        allow_none=True,
        field_name="bandwidth_limit_gb",
    )
    bw_used = _clean_float(
        data.get("bandwidth_used_gb"),
        min_val=0.0,
        max_val=_MAX_BW_GB,
        allow_none=True,
        field_name="bandwidth_used_gb",
    )
    pos_x = _clean_float(
        data.get("pos_x", 100),
        min_val=_MIN_POS,
        max_val=_MAX_POS,
        allow_none=False,
        field_name="pos_x",
    )
    pos_y = _clean_float(
        data.get("pos_y", 100),
        min_val=_MIN_POS,
        max_val=_MAX_POS,
        allow_none=False,
        field_name="pos_y",
    )
    now_ns = time.time_ns()
    return (
        node_id,
        name,
        category,
        _clean_str(data.get("role"), max_len=80, field_name="role"),
        _clean_str(data.get("ssh_alias"), max_len=64, field_name="ssh_alias"),
        _clean_str(data.get("provider"), max_len=64, field_name="provider"),
        _clean_str(data.get("region"), max_len=64, field_name="region"),
        _clean_str(data.get("endpoint_label"), max_len=128, field_name="endpoint_label"),
        _clean_str(data.get("spec_cpu"), max_len=64, field_name="spec_cpu"),
        _clean_str(data.get("spec_ram"), max_len=64, field_name="spec_ram"),
        _clean_str(data.get("spec_disk"), max_len=64, field_name="spec_disk"),
        bw_limit,
        bw_used,
        billing_cycle,
        _clean_str(data.get("cost_label"), max_len=64, field_name="cost_label"),
        _clean_str(data.get("expire_date"), max_len=32, field_name="expire_date"),
        json.dumps(services, ensure_ascii=False, separators=(",", ":")),
        group_scope,
        status,
        pos_x,
        pos_y,
        json.dumps(metrics, ensure_ascii=False, separators=(",", ":")),
        _clean_str(data.get("notes"), max_len=1000, field_name="notes", strip=False),
        now_ns,
        _clean_http_url(data.get("provider_url")),
    )


_UPSERT_NODE_SQL = """
INSERT INTO infra_nodes(
    id, name, category, role, ssh_alias, provider, region, endpoint_label,
    spec_cpu, spec_ram, spec_disk, bandwidth_limit_gb, bandwidth_used_gb,
    billing_cycle, cost_label, expire_date, services_json, group_scope,
    status, pos_x, pos_y, metrics_json, notes, updated_ns, provider_url
) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
    name=excluded.name,
    category=excluded.category,
    role=excluded.role,
    ssh_alias=excluded.ssh_alias,
    provider=excluded.provider,
    region=excluded.region,
    endpoint_label=excluded.endpoint_label,
    spec_cpu=excluded.spec_cpu,
    spec_ram=excluded.spec_ram,
    spec_disk=excluded.spec_disk,
    bandwidth_limit_gb=excluded.bandwidth_limit_gb,
    bandwidth_used_gb=excluded.bandwidth_used_gb,
    billing_cycle=excluded.billing_cycle,
    cost_label=excluded.cost_label,
    expire_date=excluded.expire_date,
    services_json=excluded.services_json,
    group_scope=excluded.group_scope,
    status=excluded.status,
    pos_x=excluded.pos_x,
    pos_y=excluded.pos_y,
    metrics_json=excluded.metrics_json,
    notes=excluded.notes,
    updated_ns=excluded.updated_ns,
    provider_url=excluded.provider_url
"""


def upsert_node(
    db: sqlite3.Connection, data: dict[str, Any], *, actor: str = "admin"
) -> dict[str, Any]:
    row = _validate_node(data)
    with db:
        db.execute(_UPSERT_NODE_SQL, row)
    record_audit(
        db,
        actor=actor,
        action="node_upsert",
        target_type="infra_node",
        target_id=row[0],
        detail={"category": row[2], "group_scope": row[17], "status": row[18]},
    )
    return _row_to_node(row)


def delete_node(db: sqlite3.Connection, node_id: str, *, actor: str = "admin") -> bool:
    slug = _clean_slug(node_id, "node.id")
    with db:
        db.execute("DELETE FROM infra_links WHERE source_id=? OR target_id=?", (slug, slug))
        cur = db.execute("DELETE FROM infra_nodes WHERE id=?", (slug,))
        deleted = cur.rowcount > 0
    if deleted:
        record_audit(
            db,
            actor=actor,
            action="node_delete",
            target_type="infra_node",
            target_id=slug,
            detail={"deleted": True},
        )
    return deleted


def _validate_link(db: sqlite3.Connection, data: dict[str, Any]) -> tuple[Any, ...]:
    if not isinstance(data, dict):
        raise TypeError("连线参数无效")
    _reject_secrets(data)
    link_id = _clean_slug(data.get("id"), "link.id")
    source_id = _clean_slug(data.get("source_id"), "source_id")
    target_id = _clean_slug(data.get("target_id"), "target_id")
    if source_id == target_id:
        raise ValueError("连线起点与终点不能相同")
    for nid in (source_id, target_id):
        if db.execute("SELECT 1 FROM infra_nodes WHERE id=?", (nid,)).fetchone() is None:
            raise ValueError(f"关联节点不存在: {nid}")
    protocol = str(data.get("protocol") or "https")
    if protocol not in LINK_PROTOCOLS:
        raise ValueError("连线协议无效")
    status = str(data.get("status") or "active")
    if status not in LINK_STATUSES:
        raise ValueError("连线状态无效")
    animated = data.get("animated", True)
    if type(animated) is not bool:
        raise ValueError("animated 必须是布尔值")
    now_ns = time.time_ns()
    return (
        link_id,
        source_id,
        target_id,
        _clean_str(data.get("label"), max_len=64, field_name="label"),
        protocol,
        status,
        int(animated),
        _clean_str(data.get("notes"), max_len=500, field_name="notes", strip=False),
        now_ns,
    )


_UPSERT_LINK_SQL = """
INSERT INTO infra_links(
    id, source_id, target_id, label, protocol, status, animated, notes, updated_ns
) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
    source_id=excluded.source_id,
    target_id=excluded.target_id,
    label=excluded.label,
    protocol=excluded.protocol,
    status=excluded.status,
    animated=excluded.animated,
    notes=excluded.notes,
    updated_ns=excluded.updated_ns
"""


def upsert_link(
    db: sqlite3.Connection, data: dict[str, Any], *, actor: str = "admin"
) -> dict[str, Any]:
    row = _validate_link(db, data)
    with db:
        db.execute(_UPSERT_LINK_SQL, row)
    record_audit(
        db,
        actor=actor,
        action="link_upsert",
        target_type="infra_link",
        target_id=row[0],
        detail={"source_id": row[1], "target_id": row[2], "protocol": row[4]},
    )
    return _row_to_link(row)


def delete_link(db: sqlite3.Connection, link_id: str, *, actor: str = "admin") -> bool:
    slug = _clean_slug(link_id, "link.id")
    with db:
        cur = db.execute("DELETE FROM infra_links WHERE id=?", (slug,))
        deleted = cur.rowcount > 0
    if deleted:
        record_audit(
            db,
            actor=actor,
            action="link_delete",
            target_type="infra_link",
            target_id=slug,
            detail={"deleted": True},
        )
    return deleted


def save_layout(
    db: sqlite3.Connection, positions: list[dict[str, Any]], *, actor: str = "admin"
) -> int:
    if not isinstance(positions, list):
        raise TypeError("positions 必须是数组")
    updates: list[tuple[float, float, int, str]] = []
    now_ns = time.time_ns()
    for item in positions:
        if not isinstance(item, dict):
            raise TypeError("布局坐标项无效")
        nid = _clean_slug(item.get("id"), "node.id")
        raw_x = item.get("pos_x", item.get("x"))
        raw_y = item.get("pos_y", item.get("y"))
        if isinstance(raw_x, bool) or not isinstance(raw_x, (int, float)) or not math.isfinite(float(raw_x)):
            raise ValueError("pos_x 必须是有效数字")
        if isinstance(raw_y, bool) or not isinstance(raw_y, (int, float)) or not math.isfinite(float(raw_y)):
            raise ValueError("pos_y 必须是有效数字")
        px = max(_MIN_POS, min(_MAX_POS, float(raw_x)))
        py = max(_MIN_POS, min(_MAX_POS, float(raw_y)))
        updates.append((px, py, now_ns, nid))
    updated = 0
    with db:
        for params in updates:
            cur = db.execute(
                "UPDATE infra_nodes SET pos_x=?, pos_y=?, updated_ns=? WHERE id=?",
                params,
            )
            updated += cur.rowcount
    if updated:
        record_audit(
            db,
            actor=actor,
            action="layout_save",
            target_type="infra_layout",
            detail={"updated": updated},
        )
    return updated


DEFAULT_TOPOLOGY_NODES: list[dict[str, Any]] = [
    {
        "id": "client-apps",
        "name": "成员客户端",
        "category": "client",
        "role": "OpenAI / Gemini 兼容客户端",
        "group_scope": "shared",
        "status": "online",
        "pos_x": 60,
        "pos_y": 260,
        "billing_cycle": "free",
    },
    {
        "id": "demo-node-d",
        "name": "示例入口 A",
        "category": "entry",
        "role": "主力低延迟入口",
        "ssh_alias": "demo-node-d",
        "region": "zone-a",
        "services": [],
        "group_scope": "shared",
        "status": "online",
        "pos_x": 380,
        "pos_y": 80,
    },
    {
        "id": "demo-proxy",
        "name": "示例入口 B",
        "category": "proxy",
        "role": "公网入口与管理面板反代",
        "group_scope": "shared",
        "status": "online",
        "pos_x": 380,
        "pos_y": 260,
        "billing_cycle": "free",
    },
    {
        "id": "demo-relay-a",
        "name": "示例备用中转",
        "category": "relay",
        "role": "容灾中转节点",
        "ssh_alias": "demo-relay-a",
        "region": "zone-b",
        "services": [],
        "group_scope": "backup",
        "status": "standby",
        "pos_x": 380,
        "pos_y": 440,
    },
    {
        "id": "demo-node-a",
        "name": "示例主网关",
        "category": "gateway",
        "role": "Relay / New API / Nginx / 管理面",
        "ssh_alias": "demo-node-a",
        "region": "zone-c",
        "services": [],
        "group_scope": "shared",
        "status": "online",
        "pos_x": 720,
        "pos_y": 260,
    },
    {
        "id": "fg-backend-01",
        "name": "一号组后端",
        "category": "backend",
        "role": "family01 独占成员后端",
        "services": [],
        "group_scope": "family01",
        "status": "online",
        "pos_x": 1060,
        "pos_y": 170,
        "billing_cycle": "free",
    },
    {
        "id": "fg-backend-02",
        "name": "二号组后端",
        "category": "backend",
        "role": "family02 独占成员后端",
        "services": [],
        "group_scope": "family02",
        "status": "online",
        "pos_x": 1060,
        "pos_y": 350,
        "billing_cycle": "free",
    },
    {
        "id": "demo-node-b",
        "name": "二号组独立出口",
        "category": "egress",
        "role": "示例独立出口",
        "ssh_alias": "demo-node-b",
        "region": "zone-c",
        "services": [],
        "group_scope": "family02",
        "status": "online",
        "pos_x": 1400,
        "pos_y": 350,
    },
]

DEFAULT_TOPOLOGY_LINKS: list[dict[str, Any]] = [
    {
        "id": "lnk-client-opt",
        "source_id": "client-apps",
        "target_id": "demo-node-d",
        "label": "优化直连",
        "protocol": "https",
        "status": "active",
        "animated": True,
    },
    {
        "id": "lnk-client-proxy",
        "source_id": "client-apps",
        "target_id": "demo-proxy",
        "label": "主域名入口",
        "protocol": "https",
        "status": "active",
        "animated": True,
    },
    {
        "id": "lnk-client-backup",
        "source_id": "client-apps",
        "target_id": "demo-relay-a",
        "label": "备用中转",
        "protocol": "https",
        "status": "standby",
        "animated": False,
    },
    {
        "id": "lnk-opt-prod",
        "source_id": "demo-node-d",
        "target_id": "demo-node-a",
        "label": "TCP 转发",
        "protocol": "tcp",
        "status": "active",
        "animated": True,
    },
    {
        "id": "lnk-proxy-prod",
        "source_id": "demo-proxy",
        "target_id": "demo-node-a",
        "label": "隧道回源",
        "protocol": "tunnel",
        "status": "active",
        "animated": True,
    },
    {
        "id": "lnk-backup-prod",
        "source_id": "demo-relay-a",
        "target_id": "demo-node-a",
        "label": "容灾回源",
        "protocol": "tcp",
        "status": "standby",
        "animated": False,
    },
    {
        "id": "lnk-prod-fg01",
        "source_id": "demo-node-a",
        "target_id": "fg-backend-01",
        "label": "回环 HTTP",
        "protocol": "http",
        "status": "active",
        "animated": True,
    },
    {
        "id": "lnk-prod-fg02",
        "source_id": "demo-node-a",
        "target_id": "fg-backend-02",
        "label": "Unix Socket",
        "protocol": "unix_socket",
        "status": "active",
        "animated": True,
    },
    {
        "id": "lnk-fg02-egress02",
        "source_id": "fg-backend-02",
        "target_id": "demo-node-b",
        "label": "WireGuard 隧道",
        "protocol": "wireguard",
        "status": "active",
        "animated": True,
    },
]


def _load_seed_topology() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    raw_path = (os.getenv("FAMILY_TOPOLOGY_FILE") or "").strip()
    if raw_path:
        path = Path(raw_path)
        if path.is_file():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                nodes = data.get("nodes")
                links = data.get("links", [])
                if isinstance(nodes, list) and isinstance(links, list):
                    return nodes, links
    return DEFAULT_TOPOLOGY_NODES, DEFAULT_TOPOLOGY_LINKS


def seed_default_topology(
    db: sqlite3.Connection, *, force: bool = False, actor: str = "admin"
) -> dict[str, Any]:
    node_count = int(db.execute("SELECT COUNT(*) FROM infra_nodes").fetchone()[0])
    link_count = int(db.execute("SELECT COUNT(*) FROM infra_links").fetchone()[0])
    if node_count > 0 and not force:
        return {"seeded": False, "nodes": node_count, "links": link_count}
    seed_nodes, seed_links = _load_seed_topology()
    node_rows = [_validate_node(n) for n in seed_nodes]
    with db:
        for row in node_rows:
            db.execute(_UPSERT_NODE_SQL, row)
        link_rows = [_validate_link(db, lnk) for lnk in seed_links]
        for row in link_rows:
            db.execute(_UPSERT_LINK_SQL, row)
    record_audit(
        db,
        actor=actor,
        action="topology_seed",
        target_type="infra_topology",
        detail={"force": force, "nodes": len(node_rows), "links": len(link_rows)},
    )
    return {"seeded": True, "nodes": len(node_rows), "links": len(link_rows)}


def _derive_host_status(
    host: dict[str, Any], bw_used_gb: float | None, bw_limit_gb: float | None
) -> str:
    if not host.get("ok"):
        return "offline"
    services = host.get("services")
    if isinstance(services, dict) and any(str(v) != "active" for v in services.values()):
        return "degraded"
    disk_pct = host.get("disk_pct")
    if isinstance(disk_pct, (int, float)) and disk_pct >= 85:
        return "degraded"
    mem_avail = host.get("mem_avail_mb")
    if isinstance(mem_avail, (int, float)) and mem_avail < 150:
        return "degraded"
    if (
        isinstance(bw_used_gb, (int, float))
        and isinstance(bw_limit_gb, (int, float))
        and bw_limit_gb > 0
        and (bw_used_gb / bw_limit_gb) >= 0.85
    ):
        return "degraded"
    return "online"


def _clean_public_probes(raw: Any) -> list[dict[str, Any]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise TypeError("体检快照 public 字段必须是数组")
    cleaned: list[dict[str, Any]] = []
    for item in raw[:20]:
        if not isinstance(item, dict):
            continue
        name = _clean_str(item.get("name"), max_len=64, field_name="public.name")
        if not name:
            continue
        status_raw = item.get("status")
        status_val = (
            int(status_raw)
            if isinstance(status_raw, (int, float))
            and not isinstance(status_raw, bool)
            and 0 <= int(status_raw) <= 999
            else 0
        )
        exp_raw = item.get("expected")
        exp_val = (
            int(exp_raw)
            if isinstance(exp_raw, (int, float))
            and not isinstance(exp_raw, bool)
            and 0 <= int(exp_raw) <= 999
            else 0
        )
        lat_raw = item.get("latency_s")
        lat_val = (
            round(float(lat_raw), 3)
            if isinstance(lat_raw, (int, float))
            and not isinstance(lat_raw, bool)
            and math.isfinite(float(lat_raw))
            and float(lat_raw) >= 0
            else None
        )
        sev_raw = str(item.get("severity") or "info").lower()
        sev_val = sev_raw if sev_raw in ("critical", "warn", "info") else "info"
        err_val = _clean_str(item.get("error"), max_len=120, field_name="public.error")
        cleaned.append(
            {
                "name": name,
                "status": status_val,
                "expected": exp_val,
                "latency_s": lat_val,
                "ok": bool(item.get("ok")),
                "severity": sev_val,
                "error": err_val,
            }
        )
    return cleaned


def import_health_snapshot(
    db: sqlite3.Connection, report: dict[str, Any], *, actor: str = "admin"
) -> dict[str, Any]:
    if not isinstance(report, dict):
        raise TypeError("体检快照格式无效")
    _reject_secrets(report)
    hosts = report.get("hosts")
    if not isinstance(hosts, dict):
        raise TypeError("体检快照缺少 hosts 字段")
    checked_at = _clean_str(report.get("checked_at"), max_len=64, field_name="checked_at")
    public_probes = _clean_public_probes(report.get("public"))

    existing_rows = db.execute(
        "SELECT id, ssh_alias, bandwidth_used_gb, bandwidth_limit_gb, services_json, metrics_json FROM infra_nodes"
    ).fetchall()
    by_alias: dict[str, list[tuple[Any, ...]]] = {}
    by_id: dict[str, tuple[Any, ...]] = {}
    for row in existing_rows:
        by_id[row[0]] = row
        if row[1]:
            by_alias.setdefault(row[1], []).append(row)

    updated_nodes: list[str] = []
    unmatched_hosts: list[str] = []
    now_ns = time.time_ns()

    with db:
        for alias, host in hosts.items():
            if not isinstance(alias, str) or not isinstance(host, dict):
                continue
            matched = list(by_alias.get(alias, ()))
            if not matched and alias in by_id:
                matched = [by_id[alias]]
            if not matched:
                unmatched_hosts.append(alias)
                continue

            bw_used_raw = host.get("bw_month_gb")
            if bw_used_raw is None and str(host.get("bw_unit") or "GB").upper() == "GB":
                bw_used_raw = host.get("bw_month")
            bw_limit_raw = host.get("bw_limit_gb")
            if bw_limit_raw is None and str(host.get("bw_unit") or "GB").upper() == "GB":
                bw_limit_raw = host.get("bw_limit")

            bw_used_val = (
                float(bw_used_raw)
                if isinstance(bw_used_raw, (int, float))
                and not isinstance(bw_used_raw, bool)
                and math.isfinite(float(bw_used_raw))
                else None
            )
            bw_limit_val = (
                float(bw_limit_raw)
                if isinstance(bw_limit_raw, (int, float))
                and not isinstance(bw_limit_raw, bool)
                and math.isfinite(float(bw_limit_raw))
                else None
            )
            raw_services = host.get("services")
            services_dict = raw_services if isinstance(raw_services, dict) else {}

            metrics_raw: dict[str, Any] = {
                "ok": bool(host.get("ok")),
                "checked_at": checked_at,
            }
            for key in (
                "load1",
                "mem_avail_mb",
                "mem_total_mb",
                "disk_pct",
                "wg_age_sec",
                "role",
                "uptime",
                "nft_total_mb",
                "bw_interface",
                "bw_unit",
                "latency_ms",
            ):
                if key in host and host[key] is not None:
                    metrics_raw[key] = host[key]
            if services_dict:
                metrics_raw["services"] = {
                    str(k)[:64]: str(v)[:32] for k, v in list(services_dict.items())[:20]
                }
            metrics = _clean_metrics(metrics_raw)
            metrics_json = json.dumps(metrics, ensure_ascii=False, separators=(",", ":"))

            for nid, _alias, old_used, old_limit, old_svcs_json, _old_metrics in matched:
                next_used = bw_used_val if bw_used_val is not None else old_used
                next_limit = bw_limit_val if bw_limit_val is not None else old_limit
                status = _derive_host_status(host, next_used, next_limit)
                if services_dict:
                    svc_list = _clean_str_list(
                        list(services_dict.keys()),
                        max_items=20,
                        max_item_len=64,
                        field_name="services",
                    )
                    next_svcs_json = json.dumps(
                        svc_list, ensure_ascii=False, separators=(",", ":")
                    )
                else:
                    next_svcs_json = old_svcs_json
                db.execute(
                    """UPDATE infra_nodes
                       SET status=?, bandwidth_used_gb=?, bandwidth_limit_gb=?,
                           services_json=?, metrics_json=?, updated_ns=?
                       WHERE id=?""",
                    (
                        status,
                        next_used,
                        next_limit,
                        next_svcs_json,
                        metrics_json,
                        now_ns,
                        nid,
                    ),
                )
                updated_nodes.append(nid)

        if _has_table(db, "infra_health_meta"):
            db.execute(
                """INSERT INTO infra_health_meta(id, checked_at, public_json, updated_ns)
                   VALUES(1, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                       checked_at=excluded.checked_at,
                       public_json=excluded.public_json,
                       updated_ns=excluded.updated_ns""",
                (
                    checked_at,
                    json.dumps(public_probes, ensure_ascii=False, separators=(",", ":")),
                    now_ns,
                ),
            )

    record_audit(
        db,
        actor=actor,
        action="health_snapshot_import",
        target_type="infra_topology",
        detail={
            "updated_count": len(updated_nodes),
            "unmatched_count": len(unmatched_hosts),
            "public_count": len(public_probes),
            "checked_at": checked_at,
        },
    )
    return {
        "updated_nodes": updated_nodes,
        "unmatched_hosts": unmatched_hosts,
        "public_count": len(public_probes),
        "checked_at": checked_at,
    }


def import_registry_bundle(
    db: sqlite3.Connection,
    bundle: dict[str, Any],
    *,
    merge: bool = True,
    actor: str = "admin",
) -> dict[str, Any]:
    if not isinstance(bundle, dict):
        raise TypeError("台账导入包必须是对象")
    _reject_secrets(bundle)

    raw_profiles = bundle.get("member_profiles", [])
    raw_nodes = bundle.get("nodes", [])
    raw_links = bundle.get("links", [])
    if not isinstance(raw_profiles, list) or not isinstance(raw_nodes, list) or not isinstance(raw_links, list):
        raise TypeError("台账导入包字段必须为数组")
    if len(raw_profiles) > 200 or len(raw_nodes) > 200 or len(raw_links) > 500:
        raise ValueError("台账导入包数量超出安全上限")

    profile_rows = [_validate_member_profile(item) for item in raw_profiles]
    node_rows = [_validate_node(item) for item in raw_nodes]

    with db:
        if not merge:
            db.execute("DELETE FROM infra_links")
            db.execute("DELETE FROM infra_nodes")
            db.execute("DELETE FROM member_profiles")
        for row in profile_rows:
            db.execute(_UPSERT_PROFILE_SQL, row)
        for row in node_rows:
            db.execute(_UPSERT_NODE_SQL, row)
        link_rows = [_validate_link(db, item) for item in raw_links]
        for row in link_rows:
            db.execute(_UPSERT_LINK_SQL, row)

    record_audit(
        db,
        actor=actor,
        action="registry_import",
        target_type="registry",
        detail={
            "merge": merge,
            "member_profiles": len(profile_rows),
            "nodes": len(node_rows),
            "links": len(link_rows),
        },
    )
    return {
        "member_profiles": len(profile_rows),
        "nodes": len(node_rows),
        "links": len(link_rows),
    }
