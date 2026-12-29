"""Privacy-safe admin audit log. Never stores cookies, tokens, emails, or chat text."""

from __future__ import annotations

import json
import sqlite3
import time
from contextlib import closing
from pathlib import Path
from typing import Any

_SENSITIVE_KEY_PARTS = (
    "cookie",
    "token",
    "secret",
    "password",
    "email",
    "inject_text",
    "prompt",
    "content",
)
_MAX_STR_LEN = 160
_MAX_DEPTH = 6


def _is_sensitive_key(key: str) -> bool:
    low = key.lower()
    return any(part in low for part in _SENSITIVE_KEY_PARTS)


def _sanitize_detail(value: Any, *, depth: int = 0) -> Any:
    if depth >= _MAX_DEPTH:
        return "[truncated]"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value[:_MAX_STR_LEN]
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for k, v in value.items():
            ks = str(k)
            if _is_sensitive_key(ks):
                continue
            cleaned[ks[:64]] = _sanitize_detail(v, depth=depth + 1)
        return cleaned
    if isinstance(value, (list, tuple, set)):
        return [_sanitize_detail(item, depth=depth + 1) for item in list(value)[:50]]
    return str(value)[:_MAX_STR_LEN]


def record_audit(
    db: sqlite3.Connection,
    *,
    actor: str,
    action: str,
    target_type: str,
    target_id: str = "",
    detail: dict[str, Any] | None = None,
    outcome: str = "ok",
) -> bool:
    """Persist one redacted audit entry without raising on database errors."""
    try:
        exists = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='admin_audit_log'"
        ).fetchone()
        if exists is None:
            return False
        safe_outcome = outcome if outcome in ("ok", "error") else "error"
        safe_detail = _sanitize_detail(detail) if isinstance(detail, dict) else {}
        payload = json.dumps(safe_detail, ensure_ascii=False, separators=(",", ":"))
        sql = (
            "INSERT INTO admin_audit_log("
            "created_ns, actor, action, target_type, target_id, detail_json, outcome"
            ") VALUES(?, ?, ?, ?, ?, ?, ?)"
        )
        args = (
            time.time_ns(),
            str(actor)[:64],
            str(action)[:64],
            str(target_type)[:64],
            str(target_id)[:128],
            payload,
            safe_outcome,
        )
        if db.in_transaction:
            db.execute(sql, args)
        else:
            with db:
                db.execute(sql, args)
        return True
    except (sqlite3.Error, TypeError, ValueError):
        return False


def query_audit(
    path: Path,
    *,
    limit: int = 50,
    offset: int = 0,
    action: str | None = None,
    target_type: str | None = None,
) -> dict[str, Any]:
    """Read-only snapshot query for admin audit entries."""
    lim = max(1, min(int(limit), 200))
    off = max(0, int(offset))
    with closing(
        sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)
    ) as db:
        db.execute("BEGIN")
        exists = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='admin_audit_log'"
        ).fetchone()
        if exists is None:
            return {"total": 0, "items": []}

        clauses: list[str] = []
        params: list[Any] = []
        if action:
            clauses.append("action = ?")
            params.append(action.strip()[:64])
        if target_type:
            clauses.append("target_type = ?")
            params.append(target_type.strip()[:64])
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""

        total = int(
            db.execute(
                f"SELECT COUNT(*) FROM admin_audit_log {where}", params
            ).fetchone()[0]
        )
        rows = db.execute(
            f"""SELECT id, created_ns, actor, action, target_type, target_id,
                       detail_json, outcome
                FROM admin_audit_log
                {where}
                ORDER BY created_ns DESC, id DESC
                LIMIT ? OFFSET ?""",
            [*params, lim, off],
        ).fetchall()

    items: list[dict[str, Any]] = []
    for row_id, created_ns, actor, act, t_type, t_id, detail_json, outcome in rows:
        try:
            detail = json.loads(detail_json) if detail_json else {}
            if not isinstance(detail, dict):
                detail = {}
        except (TypeError, ValueError):
            detail = {}
        items.append(
            {
                "id": int(row_id),
                "created_ms": int(created_ns) // 1_000_000,
                "actor": actor,
                "action": act,
                "target_type": t_type,
                "target_id": t_id,
                "detail": detail,
                "outcome": outcome,
            }
        )
    return {"total": total, "items": items}
