"""Read-only member usage. Requests and dispatches have separate start times."""

import sqlite3
from collections import Counter, defaultdict
from contextlib import closing
from pathlib import Path

from .congestion import congestion_snapshot
from .quota_pools import (
    ESTIMATE_EXCLUDED_OUTCOMES,
    ESTIMATE_MIN_WAIT_NS,
    ESTIMATE_QUEUE_OUTCOMES,
    QuotaPools,
    has_attempt_estimates,
)
from .quota_status import quota_status

# New API 当前启用的原生入口。别名共用对应的池，历史模型仅显示在用量明细。
ACTIVE_MODELS = [
    "gemini-helium",
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
]

REQUESTS = """
SELECT r.model, r.binding, count(*) AS requests,
       sum(r.state='not_sent') AS not_sent,
       sum(r.state='open') AS open_requests,
       sum(r.state='interrupted') AS interrupted
FROM requests r JOIN bindings b ON b.version=r.binding
WHERE b.member=? AND r.started_ns>=? AND r.started_ns<?
GROUP BY r.model, r.binding
"""

_EXCLUDED_SQL = ", ".join(f"'{o}'" for o in ESTIMATE_EXCLUDED_OUTCOMES)
_QUEUE_SQL = ", ".join(f"'{o}'" for o in ESTIMATE_QUEUE_OUTCOMES)
_EST_COND = (
    "u.state='unknown' AND u.input_tokens IS NULL AND u.output_tokens IS NULL "
    "AND est.est_input_tokens > 0 "
    f"AND coalesce(ae.outcome, 'unknown') NOT IN ({_EXCLUDED_SQL}) "
    f"AND (coalesce(ae.outcome, 'unknown') IN ({_QUEUE_SQL}) "
    f"OR (u.ended_ns IS NOT NULL AND (u.ended_ns - u.started_ns) >= {ESTIMATE_MIN_WAIT_NS}))"
)

ATTEMPTS_WITH_ESTIMATES = f"""
SELECT u.model, u.binding, count(*) AS attempts,
       sum(u.round=1 AND u.retry>0) AS retries, sum(u.round>1) AS continuations,
       sum(u.state='reported') AS reported, sum(u.state='unknown') AS unknown,
       sum(u.state='pending') AS pending,
       sum(u.state='unknown' AND (u.input_tokens IS NOT NULL OR u.output_tokens IS NOT NULL)) AS partial,
       sum(CASE WHEN u.state='unknown' THEN coalesce(u.input_tokens,0)+coalesce(u.output_tokens,0)
           ELSE 0 END) AS partial_tokens,
       sum(CASE WHEN {_EST_COND} THEN 1 ELSE 0 END) AS estimated_unknown,
       sum(CASE WHEN {_EST_COND} THEN est.est_input_tokens ELSE 0 END) AS estimated_unknown_tokens,
       sum(CASE WHEN u.state='reported' THEN u.input_tokens ELSE 0 END) AS input_tokens,
       sum(CASE WHEN u.state='reported' THEN u.output_tokens ELSE 0 END) AS output_tokens,
       sum(CASE WHEN u.state='reported' THEN coalesce(u.cached_tokens,0) ELSE 0 END) AS cached_tokens,
       sum(CASE WHEN u.state='reported' THEN coalesce(u.thinking_tokens,0) ELSE 0 END) AS thinking_tokens
FROM usage_by_attempt u
LEFT JOIN attempt_events ae ON ae.request_id = u.request_id AND ae.seq = u.seq
LEFT JOIN attempt_estimates est ON est.request_id = u.request_id AND est.seq = u.seq
WHERE u.member=? AND u.started_ns>=? AND u.started_ns<?
GROUP BY u.model, u.binding
"""

ATTEMPTS_NO_ESTIMATES = """
SELECT model, binding, count(*) AS attempts,
       sum(round=1 AND retry>0) AS retries, sum(round>1) AS continuations,
       sum(state='reported') AS reported, sum(state='unknown') AS unknown,
       sum(state='pending') AS pending,
       sum(state='unknown' AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL)) AS partial,
       sum(CASE WHEN state='unknown' THEN coalesce(input_tokens,0)+coalesce(output_tokens,0)
           ELSE 0 END) AS partial_tokens,
       0 AS estimated_unknown,
       0 AS estimated_unknown_tokens,
       sum(CASE WHEN state='reported' THEN input_tokens ELSE 0 END) AS input_tokens,
       sum(CASE WHEN state='reported' THEN output_tokens ELSE 0 END) AS output_tokens,
       sum(CASE WHEN state='reported' THEN coalesce(cached_tokens,0) ELSE 0 END) AS cached_tokens,
       sum(CASE WHEN state='reported' THEN coalesce(thinking_tokens,0) ELSE 0 END) AS thinking_tokens
FROM usage_by_attempt
WHERE member=? AND started_ns>=? AND started_ns<?
GROUP BY model, binding
"""


def usage_summary(
    path: Path,
    member: int,
    start_ms: int,
    end_ms: int,
    *,
    quota_snapshot: tuple[int, dict, dict] | None = None,
) -> dict:
    """Aggregate [start_ms, end_ms) in one snapshot without opening a writer."""
    params = (member, start_ms * 1_000_000, end_ms * 1_000_000)
    groups = defaultdict(Counter)
    fields = []
    extra = {}
    with closing(
        sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)
    ) as db:
        db.execute("BEGIN")
        if quota_snapshot is not None:
            extra["quota"] = quota_status(
                db, QuotaPools.load(), member, ACTIVE_MODELS, *quota_snapshot
            )
            extra["congestion"] = congestion_snapshot(
                db, quota_snapshot[0], ACTIVE_MODELS
            )
        attempts_sql = (
            ATTEMPTS_WITH_ESTIMATES
            if has_attempt_estimates(db)
            else ATTEMPTS_NO_ESTIMATES
        )
        for sql in (REQUESTS, attempts_sql):
            rows = db.execute(sql, params)
            names = [col[0] for col in rows.description[2:]]
            fields.extend(names)
            for model, version, *values in rows:
                groups[model, version].update(dict(zip(names, values, strict=True)))

    def counts(data):
        # Cached input and thinking are subsets of the reported token totals.
        return {
            **{key: data[key] for key in fields},
            "total_tokens": data["input_tokens"] + data["output_tokens"],
            "tokens_complete": data["attempts"] == data["reported"],
        }

    total = Counter()
    models = defaultdict(Counter)
    history = []
    for (model, version), data in sorted(groups.items()):
        total.update(data)
        models[model].update(data)
        history.append({"model": model, "binding": version, **counts(data)})
    return {
        **extra,
        "start_ms": start_ms,
        "end_ms": end_ms,
        "totals": counts(total),
        "models": [{"model": name, **counts(data)} for name, data in models.items()],
        "by_binding": history,
    }
