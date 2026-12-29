"""Read-only group analytics, request logs, binding history, and quota pool rules."""

from __future__ import annotations

import sqlite3
import time
from collections import Counter, defaultdict
from contextlib import closing
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .quota_pools import (
    ESTIMATE_EXCLUDED_OUTCOMES,
    ESTIMATE_MIN_WAIT_NS,
    ESTIMATE_QUEUE_OUTCOMES,
    QuotaPools,
    has_attempt_estimates,
)
from .quota_window import quota_window
from .request_guard import LIMITS
from .usage_summary import ACTIVE_MODELS

CST = timezone(timedelta(hours=8))
_MAX_MS = (2**63 - 1) // 1_000_000
_EXCLUDED_SQL = ", ".join(f"'{o}'" for o in ESTIMATE_EXCLUDED_OUTCOMES)
_QUEUE_SQL = ", ".join(f"'{o}'" for o in ESTIMATE_QUEUE_OUTCOMES)
_EST_COND = (
    "a.state='unknown' AND a.input_tokens IS NULL AND a.output_tokens IS NULL "
    "AND est.est_input_tokens > 0 "
    f"AND coalesce(ae.outcome, 'unknown') NOT IN ({_EXCLUDED_SQL}) "
    f"AND (coalesce(ae.outcome, 'unknown') IN ({_QUEUE_SQL}) "
    f"OR (a.ended_ns IS NOT NULL AND (a.ended_ns - a.started_ns) >= {ESTIMATE_MIN_WAIT_NS}))"
)


def _has_table(db: sqlite3.Connection, name: str) -> bool:
    return (
        db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
        ).fetchone()
        is not None
    )


def _bucket_label(ns: int, bucket: str) -> str:
    dt = datetime.fromtimestamp(ns / 1_000_000_000, UTC).astimezone(CST)
    if bucket == "hour":
        return dt.strftime("%m-%d %H:00")
    return dt.strftime("%m-%d")


def _new_counter() -> Counter[str]:
    return Counter()


def _finalize_bucket(counts: Counter[str]) -> dict[str, Any]:
    input_tok = int(counts["input_tokens"])
    output_tok = int(counts["output_tokens"])
    attempts = int(counts["attempts"])
    reported = int(counts["reported"])
    return {
        "requests": int(counts["requests"]),
        "not_sent": int(counts["not_sent"]),
        "open_requests": int(counts["open_requests"]),
        "interrupted": int(counts["interrupted"]),
        "attempts": attempts,
        "retries": int(counts["retries"]),
        "continuations": int(counts["continuations"]),
        "reported": reported,
        "unknown": int(counts["unknown"]),
        "pending": int(counts["pending"]),
        "partial": int(counts["partial"]),
        "partial_tokens": int(counts["partial_tokens"]),
        "estimated_unknown": int(counts["estimated_unknown"]),
        "estimated_unknown_tokens": int(counts["estimated_unknown_tokens"]),
        "input_tokens": input_tok,
        "output_tokens": output_tok,
        "cached_tokens": int(counts["cached_tokens"]),
        "thinking_tokens": int(counts["thinking_tokens"]),
        "total_tokens": input_tok + output_tok,
        "tokens_complete": attempts == reported,
    }


def group_analytics(
    path: Path,
    *,
    start_ms: int,
    end_ms: int,
    bucket: str = "auto",
) -> dict[str, Any]:
    if type(start_ms) is not int or type(end_ms) is not int:
        raise ValueError("时间范围必须是整数毫秒")
    if not (0 <= start_ms < end_ms <= _MAX_MS):
        raise ValueError("时间范围无效")
    if bucket not in ("auto", "hour", "day"):
        raise ValueError("统计粒度无效")
    resolved_bucket = (
        ("hour" if (end_ms - start_ms) <= 48 * 3600 * 1000 else "day")
        if bucket == "auto"
        else bucket
    )

    start_ns = start_ms * 1_000_000
    end_ns = end_ms * 1_000_000
    totals = _new_counter()
    series_map: dict[str, Counter[str]] = defaultdict(_new_counter)
    slot_map: dict[int, Counter[str]] = defaultdict(_new_counter)
    model_map: dict[str, Counter[str]] = defaultdict(_new_counter)
    outcomes: Counter[str] = Counter()
    deliveries: Counter[str] = Counter()

    with closing(
        sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)
    ) as db:
        db.execute("BEGIN")
        req_rows = db.execute(
            """SELECT b.slot, r.model, r.started_ns, r.state, d.result
               FROM requests r
               JOIN bindings b ON b.version = r.binding
               LEFT JOIN delivery_events d ON d.request_id = r.id
               WHERE r.started_ns >= ? AND r.started_ns < ?""",
            (start_ns, end_ns),
        ).fetchall()
        for slot, model, started_ns, state, delivery_result in req_rows:
            label = _bucket_label(int(started_ns), resolved_bucket)
            for target in (totals, series_map[label], slot_map[int(slot)], model_map[model]):
                target["requests"] += 1
                if state == "not_sent":
                    target["not_sent"] += 1
                elif state == "open":
                    target["open_requests"] += 1
                elif state == "interrupted":
                    target["interrupted"] += 1
            if delivery_result:
                deliveries[str(delivery_result)] += 1

        has_est = has_attempt_estimates(db)
        est_join = (
            "LEFT JOIN attempt_estimates est ON est.request_id = a.request_id AND est.seq = a.seq"
            if has_est
            else ""
        )
        est_expr = (
            f"CASE WHEN {_EST_COND} THEN est.est_input_tokens ELSE 0 END"
            if has_est
            else "0"
        )
        att_rows = db.execute(
            f"""SELECT b.slot, r.model, a.started_ns, a.state, a.retry, a.round,
                       a.input_tokens, a.output_tokens, a.cached_tokens, a.thinking_tokens,
                       ae.outcome, {est_expr} AS est_tok
                FROM attempts a
                JOIN requests r ON r.id = a.request_id
                JOIN bindings b ON b.version = r.binding
                LEFT JOIN attempt_events ae ON ae.request_id = a.request_id AND ae.seq = a.seq
                {est_join}
                WHERE a.started_ns >= ? AND a.started_ns < ?""",
            (start_ns, end_ns),
        ).fetchall()
        for (
            slot,
            model,
            started_ns,
            state,
            retry,
            rnd,
            in_tok,
            out_tok,
            cached_tok,
            think_tok,
            outcome,
            est_tok,
        ) in att_rows:
            label = _bucket_label(int(started_ns), resolved_bucket)
            is_retry = int(rnd == 1 and retry > 0)
            is_cont = int(rnd > 1)
            is_partial = int(
                state == "unknown" and (in_tok is not None or out_tok is not None)
            )
            partial_tok = int((in_tok or 0) + (out_tok or 0)) if is_partial else 0
            est_val = int(est_tok or 0)
            is_est = int(est_val > 0)
            for target in (totals, series_map[label], slot_map[int(slot)], model_map[model]):
                target["attempts"] += 1
                target["retries"] += is_retry
                target["continuations"] += is_cont
                if state in ("reported", "unknown", "pending"):
                    target[state] += 1
                if is_partial:
                    target["partial"] += 1
                    target["partial_tokens"] += partial_tok
                if is_est:
                    target["estimated_unknown"] += 1
                    target["estimated_unknown_tokens"] += est_val
                if state == "reported":
                    target["input_tokens"] += int(in_tok or 0)
                    target["output_tokens"] += int(out_tok or 0)
                    target["cached_tokens"] += int(cached_tok or 0)
                    target["thinking_tokens"] += int(think_tok or 0)
            if outcome:
                outcomes[str(outcome)] += 1

    series = [
        {"label": label, **_finalize_bucket(counts)}
        for label, counts in sorted(series_map.items())
    ]
    by_slot = [
        {"slot": slot, **_finalize_bucket(counts)}
        for slot, counts in sorted(slot_map.items())
    ]
    by_model = [
        {"model": model, **_finalize_bucket(counts)}
        for model, counts in sorted(
            model_map.items(),
            key=lambda item: (-item[1]["requests"], item[0]),
        )
    ]
    return {
        "start_ms": start_ms,
        "end_ms": end_ms,
        "bucket": resolved_bucket,
        "totals": _finalize_bucket(totals),
        "series": series,
        "by_slot": by_slot,
        "by_model": by_model,
        "outcomes": dict(outcomes),
        "deliveries": dict(deliveries),
    }


def recent_requests(
    path: Path,
    *,
    limit: int = 50,
    offset: int = 0,
    slot: int | None = None,
    model: str | None = None,
    state: str | None = None,
    outcome: str | None = None,
    start_ms: int | None = None,
    end_ms: int | None = None,
) -> dict[str, Any]:
    """Return metadata-only inflight requests and paginated historical requests."""
    lim = max(1, min(int(limit), 200))
    off = max(0, int(offset))
    now_ms = time.time_ns() // 1_000_000

    with closing(
        sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)
    ) as db:
        db.execute("BEGIN")
        has_est = has_attempt_estimates(db)

        inflight_rows = db.execute(
            """SELECT r.id, b.slot, r.model, r.streaming, r.complete, r.started_ns,
                      (SELECT COUNT(*) FROM attempts a WHERE a.request_id = r.id) AS att_count
               FROM requests r
               JOIN bindings b ON b.version = r.binding
               WHERE r.ended_ns IS NULL OR r.state = 'open'
               ORDER BY r.started_ns DESC
               LIMIT 100"""
        ).fetchall()
        inflight = [
            {
                "id_short": str(rid)[:8],
                "slot": int(sl),
                "model": mod,
                "streaming": bool(streaming),
                "complete": bool(complete),
                "started_ms": int(s_ns) // 1_000_000,
                "elapsed_ms": max(0, now_ms - int(s_ns) // 1_000_000),
                "attempts": int(att_count or 0),
            }
            for rid, sl, mod, streaming, complete, s_ns, att_count in inflight_rows
        ]

        clauses: list[str] = []
        params: list[Any] = []
        if slot is not None:
            clauses.append("b.slot = ?")
            params.append(int(slot))
        if model:
            clauses.append("r.model = ?")
            params.append(model.strip())
        if state:
            clauses.append("r.state = ?")
            params.append(state.strip())
        if outcome:
            clauses.append("last_ae.outcome = ?")
            params.append(outcome.strip())
        if start_ms is not None:
            clauses.append("r.started_ns >= ?")
            params.append(int(start_ms) * 1_000_000)
        if end_ms is not None:
            clauses.append("r.started_ns < ?")
            params.append(int(end_ms) * 1_000_000)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""

        last_ae_join = """
            LEFT JOIN attempt_events last_ae
              ON last_ae.request_id = r.id
             AND last_ae.seq = (SELECT MAX(a2.seq) FROM attempts a2 WHERE a2.request_id = r.id)
        """

        total = int(
            db.execute(
                f"""SELECT COUNT(*)
                    FROM requests r
                    JOIN bindings b ON b.version = r.binding
                    {last_ae_join}
                    {where}""",
                params,
            ).fetchone()[0]
        )

        est_sub = (
            "(SELECT COALESCE(SUM(est.est_input_tokens), 0) FROM attempt_estimates est WHERE est.request_id = r.id)"
            if has_est
            else "0"
        )
        rows = db.execute(
            f"""SELECT r.id, b.slot, r.binding, r.model, r.streaming, r.complete,
                       r.started_ns, r.ended_ns, r.state,
                       d.mode, d.route_reason, d.has_tools, d.result,
                       last_ae.finish_code, last_ae.output_kind, last_ae.outcome,
                       (SELECT COUNT(*) FROM attempts a WHERE a.request_id = r.id) AS att_cnt,
                       (SELECT COALESCE(SUM(CASE WHEN a.round = 1 AND a.retry > 0 THEN 1 ELSE 0 END), 0)
                        FROM attempts a WHERE a.request_id = r.id) AS retry_cnt,
                       (SELECT COALESCE(SUM(CASE WHEN a.round > 1 THEN 1 ELSE 0 END), 0)
                        FROM attempts a WHERE a.request_id = r.id) AS cont_cnt,
                       (SELECT COALESCE(SUM(CASE WHEN a.state = 'reported' THEN a.input_tokens ELSE 0 END), 0)
                        FROM attempts a WHERE a.request_id = r.id) AS in_tok,
                       (SELECT COALESCE(SUM(CASE WHEN a.state = 'reported' THEN a.output_tokens ELSE 0 END), 0)
                        FROM attempts a WHERE a.request_id = r.id) AS out_tok,
                       (SELECT COALESCE(SUM(CASE WHEN a.state = 'reported' THEN COALESCE(a.cached_tokens, 0) ELSE 0 END), 0)
                        FROM attempts a WHERE a.request_id = r.id) AS cached_tok,
                       (SELECT COALESCE(SUM(CASE WHEN a.state = 'reported' THEN COALESCE(a.thinking_tokens, 0) ELSE 0 END), 0)
                        FROM attempts a WHERE a.request_id = r.id) AS think_tok,
                       {est_sub} AS est_in_tok
                FROM requests r
                JOIN bindings b ON b.version = r.binding
                LEFT JOIN delivery_events d ON d.request_id = r.id
                {last_ae_join}
                {where}
                ORDER BY r.started_ns DESC
                LIMIT ? OFFSET ?""",
            [*params, lim, off],
        ).fetchall()

    items: list[dict[str, Any]] = []
    for row in rows:
        (
            rid,
            sl,
            b_ver,
            mod,
            streaming,
            complete,
            s_ns,
            e_ns,
            st,
            mode,
            route_reason,
            has_tools,
            result,
            finish_code,
            output_kind,
            last_outcome,
            att_cnt,
            retry_cnt,
            cont_cnt,
            in_tok,
            out_tok,
            cached_tok,
            think_tok,
            est_in_tok,
        ) = row
        s_ms = int(s_ns) // 1_000_000
        e_ms = int(e_ns) // 1_000_000 if e_ns is not None else None
        dur_ms = (e_ms - s_ms) if e_ms is not None else None
        items.append(
            {
                "id_short": str(rid)[:8],
                "slot": int(sl),
                "binding_version": int(b_ver),
                "model": mod,
                "streaming": bool(streaming),
                "complete": bool(complete),
                "started_ms": s_ms,
                "ended_ms": e_ms,
                "duration_ms": dur_ms,
                "state": st,
                "attempts": int(att_cnt or 0),
                "retries": int(retry_cnt or 0),
                "continuations": int(cont_cnt or 0),
                "mode": mode or "",
                "route_reason": route_reason or "",
                "has_tools": bool(has_tools) if has_tools is not None else False,
                "result": result or "",
                "last_finish_code": finish_code,
                "last_output_kind": output_kind or "",
                "last_outcome": last_outcome or "",
                "input_tokens": int(in_tok or 0),
                "output_tokens": int(out_tok or 0),
                "cached_tokens": int(cached_tok or 0),
                "thinking_tokens": int(think_tok or 0),
                "est_input_tokens": int(est_in_tok or 0),
            }
        )

    return {"total": total, "inflight": inflight, "items": items}


def binding_history(
    path: Path,
    *,
    slot: int | None = None,
    limit: int = 50,
) -> dict[str, Any]:
    """Return immutable binding history (raw account IDs MUST be aliased by caller) and daily limits."""
    lim = max(1, min(int(limit), 200))
    with closing(
        sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)
    ) as db:
        db.execute("BEGIN")
        if slot is not None:
            b_rows = db.execute(
                """SELECT version, slot, account, shared, started_ns, ended_ns
                   FROM bindings WHERE slot = ?
                   ORDER BY version DESC LIMIT ?""",
                (int(slot), lim),
            ).fetchall()
        else:
            b_rows = db.execute(
                """SELECT version, slot, account, shared, started_ns, ended_ns
                   FROM bindings ORDER BY version DESC LIMIT ?""",
                (lim,),
            ).fetchall()

        bindings = [
            {
                "version": int(ver),
                "slot": int(sl),
                "account": str(acc),
                "shared": bool(sh),
                "started_ms": int(s_ns) // 1_000_000,
                "ended_ms": int(e_ns) // 1_000_000 if e_ns is not None else None,
                "active": e_ns is None,
            }
            for ver, sl, acc, sh, s_ns, e_ns in b_rows
        ]

        daily_limits: list[dict[str, Any]] = []
        if _has_table(db, "daily_limits"):
            clause = "WHERE b.slot = ?" if slot is not None else ""
            params: list[Any] = [int(slot), lim] if slot is not None else [lim]
            dl_rows = db.execute(
                f"""SELECT dl.request_id, dl.seq, dl.observed_ns, dl.dimension, dl.scope,
                           dl.until_ms, dl.attempts, dl.reported, dl.confirmed, dl.partial_tokens,
                           b.slot, r.model
                    FROM daily_limits dl
                    JOIN requests r ON r.id = dl.request_id
                    JOIN bindings b ON b.version = r.binding
                    {clause}
                    ORDER BY dl.observed_ns DESC
                    LIMIT ?""",
                params,
            ).fetchall()
            daily_limits = [
                {
                    "request_id_short": str(rid)[:8],
                    "seq": int(seq),
                    "observed_ms": int(obs_ns) // 1_000_000,
                    "dimension": dim,
                    "scope": scope,
                    "until_ms": int(until_ms),
                    "attempts": int(att),
                    "reported": int(rep),
                    "confirmed": bool(conf),
                    "partial_tokens": int(p_tok),
                    "slot": int(sl),
                    "model": mod,
                }
                for (
                    rid,
                    seq,
                    obs_ns,
                    dim,
                    scope,
                    until_ms,
                    att,
                    rep,
                    conf,
                    p_tok,
                    sl,
                    mod,
                ) in dl_rows
            ]

    return {"bindings": bindings, "daily_limits": daily_limits}


def quota_pools_info(now_ms: int | None = None) -> dict[str, Any]:
    ts_ms = int(now_ms) if now_ms is not None else time.time_ns() // 1_000_000
    pools = QuotaPools.load()
    aliases_by_pool: dict[str, list[str]] = defaultdict(list)
    for alias, pool in pools.aliases.items():
        if alias != pool:
            aliases_by_pool[pool].append(alias)
    pool_names = sorted(set(pools.aliases.values()))
    quota_pools_out: dict[str, dict[str, Any]] = {}
    for pool in pool_names:
        pro = pools.reference(pool, "Pro")
        ultra = pools.reference(pool, "Ultra")
        quota_pools_out[pool] = {
            "aliases": sorted(aliases_by_pool.get(pool, ())),
            "Pro": {"requests": pro.requests, "tokens": pro.tokens} if pro else None,
            "Ultra": {"requests": ultra.requests, "tokens": ultra.tokens} if ultra else None,
        }
    guard_limits = [
        {
            "complete": bool(complete),
            "low_thinking": bool(low),
            "first_s": lim.first,
            "idle_s": lim.idle,
            "total_s": lim.total,
        }
        for (complete, low), lim in sorted(LIMITS.items())
    ]
    return {
        "active_models": list(ACTIVE_MODELS),
        "quota_window": quota_window(ts_ms),
        "quota_pools": quota_pools_out,
        "request_guard_limits": guard_limits,
    }
