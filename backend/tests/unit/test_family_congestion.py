"""Unit tests for zero-quota passive upstream 503 congestion awareness."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from aistudio_api.application import retry_executor
from aistudio_api.domain.errors import RequestError
from aistudio_api.family.admin import lines, snapshot
from aistudio_api.family.bindings import Bindings
from aistudio_api.family.congestion import WINDOW_MIN, congestion_snapshot
from aistudio_api.family.sessions import current as family_route
from aistudio_api.family.usage import Usage, current_usage
from aistudio_api.family.usage_summary import ACTIVE_MODELS, usage_summary


def _make_bindings(tmp_path):
    path = tmp_path / "family.db"
    bindings = Bindings(path)
    bindings.bind(1, 2, "acc-secret-1")
    bindings.pause(1, False)
    return bindings, path


def _insert_attempt(db, request_id, binding, model, started_ns, ended_ns, state, outcome):
    db.execute(
        "INSERT INTO requests VALUES(?,?,?,?,1,0,?,?,?)",
        (request_id, "primary", binding, model, started_ns, ended_ns, "closed"),
    )
    db.execute(
        "INSERT INTO attempts(request_id,seq,retry,round,started_ns,ended_ns,state,input_tokens,output_tokens) "
        "VALUES(?,1,0,1,?,?,?,?,?)",
        (
            request_id,
            started_ns,
            ended_ns,
            state,
            10 if state == "reported" else None,
            5 if state == "reported" else None,
        ),
    )
    db.execute(
        "INSERT INTO attempt_events(request_id,seq,finish_code,output_kind,outcome) "
        "VALUES(?,1,NULL,'unobserved',?)",
        (request_id, outcome),
    )


def test_congestion_empty_db(tmp_path):
    bindings, _ = _make_bindings(tmp_path)
    try:
        now_ms = 1_800_000_000_000
        assert congestion_snapshot(bindings.db, now_ms, ACTIVE_MODELS) == {
            "window_min": WINDOW_MIN,
            "models": {},
        }
    finally:
        bindings.close()


def test_congestion_aggregates_and_filters_anonymously(tmp_path):
    bindings, path = _make_bindings(tmp_path)
    try:
        now_ms = 1_800_000_000_000
        now_ns = now_ms * 1_000_000
        sec = 1_000_000_000
        with bindings.db as db:
            # Included: 503 ended 2 min ago, waited 100s
            _insert_attempt(
                db, "r1", 1, "gemini-4-carbon", now_ns - 220 * sec, now_ns - 120 * sec, "unknown", "overloaded"
            )
            # Included: long 503 started 25 min ago, ended 5 min ago, waited 1200s
            _insert_attempt(
                db, "r2", 1, "gemini-4-carbon", now_ns - 1500 * sec, now_ns - 300 * sec, "unknown", "overloaded"
            )
            # Included in succeeded count for carbon
            _insert_attempt(
                db, "r3", 1, "gemini-4-carbon", now_ns - 100 * sec, now_ns - 60 * sec, "reported", "terminal"
            )
            # Excluded: ended > 15 min ago
            _insert_attempt(
                db, "r4", 1, "gemini-4-carbon", now_ns - 1200 * sec, now_ns - 950 * sec, "unknown", "overloaded"
            )
            # Excluded: non-503 errors
            _insert_attempt(
                db, "r5", 1, "gemini-4-neon", now_ns - 100 * sec, now_ns - 60 * sec, "unknown", "error"
            )
            _insert_attempt(
                db, "r6", 1, "gemini-4-neon", now_ns - 100 * sec, now_ns - 60 * sec, "unknown", "timeout"
            )
            # Excluded: inactive/unknown model
            _insert_attempt(
                db, "r7", 1, "legacy-model", now_ns - 100 * sec, now_ns - 60 * sec, "unknown", "overloaded"
            )

        snap = congestion_snapshot(bindings.db, now_ms, ACTIVE_MODELS)
        assert snap == {
            "window_min": 15,
            "models": {
                "gemini-4-carbon": {
                    "overloaded": 2,
                    "succeeded": 1,
                    "last_overloaded_ms": (now_ns - 120 * sec) // 1_000_000,
                    "avg_wait_s": 650,
                }
            },
        }
        assert "acc-secret-1" not in str(snap)

        summary = usage_summary(path, 2, 0, now_ms + 1, quota_snapshot=(now_ms, {"acc-secret-1": "Ultra"}, {}))
        assert summary["congestion"] == snap

        admin_view = snapshot(
            path,
            lines(bindings),
            [{"id": "acc-secret-1", "tier": "Ultra"}],
            {},
        )
        assert "congestion" in admin_view
        assert admin_view["congestion"]["window_min"] == 15
    finally:
        bindings.close()


@pytest.mark.asyncio
async def test_family_503_marks_overloaded_and_does_not_retry(tmp_path):
    bindings, _ = _make_bindings(tmp_path)
    try:
        rec = Usage(bindings.db, 1)
        rec.start("gemini-4-carbon", True, False)
        rec.round = 1
        rec.dispatch()

        route_token = family_route.set(SimpleNamespace(binding=SimpleNamespace(account="acc-secret-1")))
        usage_token = current_usage.set(rec)
        try:
            with pytest.raises(HTTPException) as exc_info:
                await retry_executor.handle_attempt_exception(
                    exc=RequestError(503, "This model is currently experiencing high demand."),
                    attempt=0,
                    model_path="gemini-4-carbon",
                    normalized_model="gemini-4-carbon",
                    request_ctx=None,
                    has_yielded_data=False,
                    endpoint="streamGenerateContent",
                    stream=True,
                    duration_ms=1234.0,
                )
            assert exc_info.value.status_code == 503
            assert rec.outcome == "overloaded"
            rec.close()
        finally:
            current_usage.reset(usage_token)
            family_route.reset(route_token)

        row = bindings.db.execute(
            "SELECT outcome FROM attempt_events WHERE request_id=? AND seq=1", (rec.id,)
        ).fetchone()
        assert row == ("overloaded",)
    finally:
        bindings.close()
