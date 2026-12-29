"""Privacy-safe, in-memory prefix-hash cache diagnostics.

Only logs keyed BLAKE2b hashes, lengths, counts, and match ratios. Never stores
or prints prompt text, keys, cookies, or media payloads.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass

logger = logging.getLogger("family.cache")

_PROCESS_KEY = os.urandom(16)
_MAX_ENTRIES = 128
_MIN_LOG_BYTES = 5000
_MIN_LOG_TOKENS = 5000

_lock = threading.Lock()
_state: OrderedDict[tuple[int, str], PrefixSnapshot] = OrderedDict()


@dataclass(frozen=True)
class PrefixSnapshot:
    sys_hash: str
    tools_hash: str
    cfg_hash: str
    turn_hashes: tuple[str, ...]
    turn_bytes: tuple[int, ...]
    total_bytes: int
    created_mono: float


def _h(data: bytes) -> str:
    return hashlib.blake2b(data, key=_PROCESS_KEY, digest_size=12).hexdigest()


def _hash_value(value: object) -> tuple[str, int]:
    if value is None:
        return "none", 0
    if hasattr(value, "model_dump"):
        value = value.model_dump(exclude_none=True)
    raw = json.dumps(
        value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str
    ).encode("utf-8", errors="ignore")
    return _h(raw), len(raw)


def _part_digest_and_size(part: object) -> tuple[object, int]:
    if hasattr(part, "model_dump"):
        data = part.model_dump(exclude_none=True)
    elif isinstance(part, dict):
        data = part
    else:
        return {"repr": _h(str(part).encode("utf-8", errors="ignore"))}, 0

    out: dict[str, object] = {}
    est_bytes = 0
    for key in sorted(data.keys()):
        val = data[key]
        if key in ("inlineData", "inline_data") and isinstance(val, dict):
            mime = str(val.get("mimeType") or val.get("mime_type") or "")
            b64 = val.get("data")
            b64_str = b64 if isinstance(b64, str) else ""
            out[key] = [mime, len(b64_str), _h(b64_str.encode("ascii", errors="ignore"))]
            est_bytes += 258 * 4
        elif key == "text" and isinstance(val, str):
            raw = val.encode("utf-8", errors="ignore")
            out[key] = [_h(raw), len(raw)]
            est_bytes += len(raw)
        else:
            hv, hb = _hash_value(val)
            out[key] = [hv, hb]
            est_bytes += hb
    return out, est_bytes


def _extract_cfg_dict(req: object) -> dict[str, object]:
    out: dict[str, object] = {}
    cfg = getattr(req, "generationConfig", None)
    if cfg is not None:
        for field in (
            "thinkingConfig",
            "temperature",
            "topP",
            "topK",
            "maxOutputTokens",
            "reasoningEffort",
            "responseMimeType",
            "responseSchema",
            "responseModalities",
        ):
            val = getattr(cfg, field, None)
            if val is not None:
                out[field] = (
                    val.model_dump(exclude_none=True)
                    if hasattr(val, "model_dump")
                    else val
                )
    req_effort = getattr(req, "reasoningEffort", None)
    if req_effort is not None:
        out["reqReasoningEffort"] = req_effort
    return out


def snapshot_request(req: object) -> PrefixSnapshot | None:
    """Compute one-way prefix hashes for a request without retaining any content."""
    if req is None:
        return None
    try:
        sys_hash, sys_bytes = _hash_value(getattr(req, "systemInstruction", None))
        tools_payload = {
            "tools": getattr(req, "tools", None),
            "toolConfig": getattr(req, "toolConfig", None),
        }
        if tools_payload["tools"] is None and tools_payload["toolConfig"] is None:
            tools_hash, tools_bytes = "none", 0
        else:
            tools_hash, tools_bytes = _hash_value(
                {
                    k: (
                        [
                            x.model_dump(exclude_none=True)
                            if hasattr(x, "model_dump")
                            else x
                            for x in v
                        ]
                        if isinstance(v, list)
                        else (v.model_dump(exclude_none=True) if hasattr(v, "model_dump") else v)
                    )
                    for k, v in tools_payload.items()
                    if v is not None
                }
            )
        cfg_dict = _extract_cfg_dict(req)
        cfg_hash, _ = _hash_value(cfg_dict) if cfg_dict else ("none", 0)

        turn_hashes: list[str] = []
        turn_bytes: list[int] = []
        contents = getattr(req, "contents", None) or ()
        total_bytes = sys_bytes + tools_bytes
        for turn in contents:
            role = str(getattr(turn, "role", None) or "user").lower()
            parts = getattr(turn, "parts", None) or ()
            part_items = []
            t_bytes = 0
            for p in parts:
                pd, pb = _part_digest_and_size(p)
                part_items.append(pd)
                t_bytes += pb
            raw_turn = json.dumps(
                {"r": role, "p": part_items},
                sort_keys=True,
                separators=(",", ":"),
            ).encode("utf-8", errors="ignore")
            turn_hashes.append(_h(raw_turn))
            turn_bytes.append(t_bytes)
            total_bytes += t_bytes

        return PrefixSnapshot(
            sys_hash=sys_hash,
            tools_hash=tools_hash,
            cfg_hash=cfg_hash,
            turn_hashes=tuple(turn_hashes),
            turn_bytes=tuple(turn_bytes),
            total_bytes=total_bytes,
            created_mono=time.monotonic(),
        )
    except Exception:
        return None


def record_and_log_cache_diag(
    member: int | None,
    model: str | None,
    snapshot: PrefixSnapshot | None,
    *,
    input_tokens: int | None,
    cached_tokens: int | None,
    round_kind: str = "main",
) -> None:
    """Compare snapshot with previous request for (member, bare_model) and emit numeric log."""
    try:
        if member is None or not model or snapshot is None:
            return
        in_tok = input_tokens if isinstance(input_tokens, int) else None
        cached_tok = cached_tokens if isinstance(cached_tokens, int) else None
        if snapshot.total_bytes < _MIN_LOG_BYTES and (in_tok or 0) < _MIN_LOG_TOKENS:
            return

        bare_model = model.strip().lower().removeprefix("models/")
        key = (int(member), bare_model)
        with _lock:
            prev = _state.get(key)
            if in_tok is not None or prev is None:
                _state[key] = snapshot
                _state.move_to_end(key)
                while len(_state) > _MAX_ENTRIES:
                    _state.popitem(last=False)

        if prev is None:
            logger.info(
                "family_cache_diag member=%d model=%s kind=%s gap_s=- sys_same=- tools_same=- "
                "cfg_same=- prefix_turns=0/%d prefix_ratio=0.00 first_diff=-1 in_tok=%s cached_tok=%s",
                int(member),
                bare_model,
                round_kind,
                len(snapshot.turn_hashes),
                "-" if in_tok is None else in_tok,
                "-" if cached_tok is None else cached_tok,
            )
            return

        gap_s = max(0.0, snapshot.created_mono - prev.created_mono)
        sys_same = int(snapshot.sys_hash == prev.sys_hash)
        tools_same = int(snapshot.tools_hash == prev.tools_hash)
        cfg_same = int(snapshot.cfg_hash == prev.cfg_hash)

        prev_turns = len(prev.turn_hashes)
        limit = min(prev_turns, len(snapshot.turn_hashes))
        matched = 0
        matched_bytes = 0
        first_diff = -1
        for idx in range(limit):
            if prev.turn_hashes[idx] == snapshot.turn_hashes[idx]:
                matched += 1
                matched_bytes += snapshot.turn_bytes[idx]
            else:
                first_diff = idx
                break

        denom = sum(prev.turn_bytes)
        prefix_ratio = (matched_bytes / denom) if denom > 0 else (1.0 if matched == prev_turns else 0.0)
        prefix_ratio = max(0.0, min(1.0, prefix_ratio))

        logger.info(
            "family_cache_diag member=%d model=%s kind=%s gap_s=%.1f sys_same=%d tools_same=%d "
            "cfg_same=%d prefix_turns=%d/%d prefix_ratio=%.2f first_diff=%d in_tok=%s cached_tok=%s",
            int(member),
            bare_model,
            round_kind,
            gap_s,
            sys_same,
            tools_same,
            cfg_same,
            matched,
            prev_turns,
            prefix_ratio,
            first_diff,
            "-" if in_tok is None else in_tok,
            "-" if cached_tok is None else cached_tok,
        )
    except Exception:
        return


def clear_cache_diag_state() -> None:
    """Clear in-memory diagnostic snapshots (for tests)."""
    with _lock:
        _state.clear()
