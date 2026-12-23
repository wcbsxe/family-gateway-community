import json

import pytest

from aistudio_api.api.responses import to_gemini_usage_metadata
from aistudio_api.api.sse import format_sse_usage
from aistudio_api.infrastructure.gateway import wire_parser as wire


@pytest.mark.parametrize(
    ("visible", "thoughts", "total", "cached"),
    [
        (1000, 2000, 13000, 6000),
        (1000, None, 11000, None),
        (0, 2000, None, 0),
        (1000, 2000, None, 6000),
        (1000, 2000, 13100, None),
    ],
)
def test_gemini_http_and_sse_usage(visible, thoughts, total, cached):
    raw = [None] * (wire.WIRE_USAGE_REASONING_TOKENS + 1)
    raw[wire.WIRE_USAGE_PROMPT_TOKENS] = 10000
    raw[wire.WIRE_USAGE_VISIBLE_COMPLETION] = visible
    raw[wire.WIRE_USAGE_REASONING_TOKENS] = thoughts
    raw[wire.WIRE_USAGE_TOTAL_TOKENS] = total
    raw[wire.WIRE_USAGE_CACHED_TOKENS] = cached
    usage = wire.parse_usage_metadata(raw)
    metadata = to_gemini_usage_metadata(usage).model_dump(exclude_none=True)
    frame = json.loads(format_sse_usage(usage).removeprefix("data: "))
    assert frame["usageMetadata"] == metadata
    assert metadata["promptTokenCount"] == 10000
    assert metadata["candidatesTokenCount"] == visible
    assert metadata["thoughtsTokenCount"] == (thoughts or 0)
    # New API adds the two Gemini fields when settling token-based usage.
    output = metadata["candidatesTokenCount"] + metadata["thoughtsTokenCount"]
    assert output == usage["completion_tokens"] == visible + (thoughts or 0)
    assert metadata["totalTokenCount"] == (total or 10000 + output)
    if cached is None:
        assert "cachedContentTokenCount" not in metadata
    else:
        assert metadata["cachedContentTokenCount"] == cached


@pytest.mark.parametrize(
    ("usage", "visible", "thoughts", "total"),
    [
        (None, 0, 0, 0),
        (
            {
                "completion_tokens": 30,
                "completion_tokens_details": {"reasoning_tokens": 9},
            },
            21,
            9,
            30,
        ),
        (
            {
                "completion_tokens_details": {
                    "visible_tokens": 21,
                    "reasoning_tokens": 9,
                }
            },
            21,
            9,
            30,
        ),
        ({"completion_tokens_details": {"reasoning_tokens": 9}}, 0, 9, 9),
    ],
)
def test_partial_gemini_usage(usage, visible, thoughts, total):
    metadata = to_gemini_usage_metadata(usage)
    assert metadata.candidatesTokenCount == visible
    assert metadata.thoughtsTokenCount == thoughts
    assert metadata.totalTokenCount == total
