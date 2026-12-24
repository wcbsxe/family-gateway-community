"""Read-only, zero-quota passive upstream 503 congestion aggregation."""

from __future__ import annotations

import sqlite3
from collections.abc import Sequence

WINDOW_MIN = 15
WINDOW_NS = WINDOW_MIN * 60 * 1_000_000_000
SCAN_PAD_NS = 20 * 60 * 1_000_000_000

CONGESTION_SQL = """
SELECT r.model,
       sum(CASE WHEN e.outcome='overloaded' THEN 1 ELSE 0 END) AS overloaded,
       sum(CASE WHEN a.state='reported' THEN 1 ELSE 0 END) AS succeeded,
       max(CASE WHEN e.outcome='overloaded' THEN a.ended_ns ELSE NULL END) AS last_overloaded_ns,
       sum(CASE WHEN e.outcome='overloaded' THEN max(0, a.ended_ns - a.started_ns) ELSE 0 END) AS wait_ns
FROM requests r
JOIN attempts a ON a.request_id=r.id
LEFT JOIN attempt_events e ON e.request_id=a.request_id AND e.seq=a.seq
WHERE r.started_ns >= ?
  AND a.ended_ns IS NOT NULL
  AND a.ended_ns >= ?
  AND a.ended_ns <= ?
GROUP BY r.model
"""


def congestion_snapshot(
    db: sqlite3.Connection,
    now_ms: int,
    active_models: Sequence[str],
) -> dict:
    """Aggregate recent anonymous upstream 503 events within the active read transaction."""
    now_ns = now_ms * 1_000_000
    cutoff_ns = max(0, now_ns - WINDOW_NS)
    scan_ns = max(0, cutoff_ns - SCAN_PAD_NS)
    allowed = set(active_models)
    models: dict[str, dict[str, int]] = {}
    for model, overloaded, succeeded, last_overloaded_ns, wait_ns in db.execute(
        CONGESTION_SQL, (scan_ns, cutoff_ns, now_ns)
    ):
        if model not in allowed or not overloaded or last_overloaded_ns is None:
            continue
        models[model] = {
            "overloaded": int(overloaded),
            "succeeded": int(succeeded or 0),
            "last_overloaded_ms": int(last_overloaded_ns // 1_000_000),
            "avg_wait_s": round((wait_ns or 0) / 1_000_000_000 / overloaded),
        }
    return {"window_min": WINDOW_MIN, "models": models}
