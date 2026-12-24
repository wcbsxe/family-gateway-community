"""Read-only member usage. Requests and dispatches have separate start times."""

import sqlite3
from collections import Counter, defaultdict
from contextlib import closing
from pathlib import Path

from .congestion import congestion_snapshot
from .quota_pools import QuotaPools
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

ATTEMPTS = """
SELECT model, binding, count(*) AS attempts,
       sum(round=1 AND retry>0) AS retries, sum(round>1) AS continuations,
       sum(state='reported') AS reported, sum(state='unknown') AS unknown,
       sum(state='pending') AS pending,
       sum(state='unknown' AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL)) AS partial,
       sum(CASE WHEN state='unknown' THEN coalesce(input_tokens,0)+coalesce(output_tokens,0)
           ELSE 0 END) AS partial_tokens,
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
        for sql in (REQUESTS, ATTEMPTS):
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
