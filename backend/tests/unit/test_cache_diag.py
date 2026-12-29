"""Tests for privacy-safe prefix-hash cache diagnostics."""

from __future__ import annotations

import logging

from aistudio_api.api.schemas import GeminiGenerateContentRequest
from aistudio_api.family.cache_diag import (
    clear_cache_diag_state,
    record_and_log_cache_diag,
    snapshot_request,
)


def _req(
    *,
    system: str = "SYS_PROMPT",
    turns: list[tuple[str, str]] | None = None,
    tools: list[dict] | None = None,
    thinking_level: str = "high",
):
    payload: dict[str, object] = {
        "systemInstruction": {"role": "user", "parts": [{"text": system}]},
        "contents": [
            {"role": r, "parts": [{"text": t}]}
            for r, t in (turns or [("user", "a" * 6000)])
        ],
        "generationConfig": {"thinkingConfig": {"thinkingLevel": thinking_level}},
    }
    if tools is not None:
        payload["tools"] = tools
    return GeminiGenerateContentRequest.model_validate(payload)


def test_cache_diag_append_sys_tools_cfg_and_history_diff(caplog):
    clear_cache_diag_state()
    caplog.set_level(logging.INFO, logger="family.cache")
    log_marker = "SYNTHETIC_CHAT_MARKER_987654"

    # 1. Baseline
    r1 = _req(
        system=f"sys-{log_marker}",
        turns=[("user", f"t0-{log_marker}-" + "x" * 6000), ("model", "reply-1")],
        tools=[{"functionDeclarations": [{"name": "lookup"}]}],
        thinking_level="high",
    )
    record_and_log_cache_diag(
        9, "models/gemini-4-neon", snapshot_request(r1), input_tokens=1500, cached_tokens=0
    )
    assert "family_cache_diag member=9 model=gemini-4-neon kind=main gap_s=-" in caplog.text

    # 2. Pure append -> prefix_ratio=1.00, first_diff=-1, sys/tools/cfg all 1
    caplog.clear()
    r2 = _req(
        system=f"sys-{log_marker}",
        turns=[
            ("user", f"t0-{log_marker}-" + "x" * 6000),
            ("model", "reply-1"),
            ("user", "next-turn"),
        ],
        tools=[{"functionDeclarations": [{"name": "lookup"}]}],
        thinking_level="high",
    )
    record_and_log_cache_diag(
        9, "gemini-4-neon", snapshot_request(r2), input_tokens=2000, cached_tokens=1400
    )
    assert "sys_same=1 tools_same=1 cfg_same=1" in caplog.text
    assert "prefix_turns=2/2 prefix_ratio=1.00 first_diff=-1" in caplog.text
    assert "in_tok=2000 cached_tok=1400" in caplog.text

    # 3. Change system prompt, tools, and thinking level
    caplog.clear()
    r3 = _req(
        system="sys-changed",
        turns=[
            ("user", f"t0-{log_marker}-" + "x" * 6000),
            ("model", "reply-1"),
            ("user", "next-turn"),
        ],
        tools=[{"functionDeclarations": [{"name": "other"}]}],
        thinking_level="low",
    )
    record_and_log_cache_diag(
        9, "gemini-4-neon", snapshot_request(r3), input_tokens=2100, cached_tokens=0
    )
    assert "sys_same=0 tools_same=0 cfg_same=0" in caplog.text

    # 4. Mutate turn 0 -> first_diff=0, prefix_ratio=0.00
    caplog.clear()
    r4 = _req(
        system="sys-changed",
        turns=[
            ("user", "mutated-" + "x" * 6000),
            ("model", "reply-1"),
            ("user", "next-turn"),
        ],
        tools=[{"functionDeclarations": [{"name": "other"}]}],
        thinking_level="low",
    )
    record_and_log_cache_diag(
        9, "gemini-4-neon", snapshot_request(r4), input_tokens=2100, cached_tokens=0
    )
    assert "prefix_turns=0/3 prefix_ratio=0.00 first_diff=0" in caplog.text

    # 5. Zero secret leakage across all log lines
    assert log_marker not in caplog.text


def test_cache_diag_skips_tiny_requests(caplog):
    clear_cache_diag_state()
    caplog.set_level(logging.INFO, logger="family.cache")
    tiny = GeminiGenerateContentRequest.model_validate(
        {"contents": [{"role": "user", "parts": [{"text": "ping"}]}]}
    )
    record_and_log_cache_diag(
        9, "gemini-4-neon", snapshot_request(tiny), input_tokens=10, cached_tokens=0
    )
    assert caplog.text == ""
