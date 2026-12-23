from copy import deepcopy

import pytest

from aistudio_api.api.sse import format_sse_error
from aistudio_api.application.api_service_gemini import _GeminiStreamResponse
from aistudio_api.domain.errors import RequestError
from aistudio_api.infrastructure.gateway.schema_encoder import (
    ToolSchemaError,
    encode_function_declaration_to_wire,
)
from aistudio_api.infrastructure.gateway.wire_spec import SchemaIndex as I


def encode(prop, **extra):
    params = {"type": "object", "properties": {"demo": prop}, **extra}
    before = deepcopy(params)
    wire = encode_function_declaration_to_wire({"name": "check", "parameters": params})
    assert params == before
    return dict(wire[2][I.PROPERTIES])["demo"]


@pytest.mark.parametrize("null", [{"type": "null"}, {"nullable": True}])
@pytest.mark.parametrize("key", ["oneOf", "anyOf"])
@pytest.mark.parametrize(
    ("item", "code"), [("STRING", 1), ("integer", 3), ("object", 6)]
)
def test_optional_items(null, key, item, code):
    array = {"type": "ARRAY", "items": {"type": item}}
    result = encode({key: [null, array], "description": "IDs"})
    assert result[I.TYPE] == 5
    assert result[I.DESCRIPTION] == "IDs"
    assert result[I.NULLABLE] is True
    assert result[I.ITEMS][I.TYPE] == code


def test_nested_ref():
    result = encode(
        {"type": "array", "items": {"$ref": "#/$defs/sub"}},
        **{
            "$defs": {
                "sub": {
                    "anyOf": [
                        {"type": "array", "items": {"type": "integer"}},
                        {"type": "null"},
                    ]
                }
            }
        },
    )
    assert result[I.ITEMS][I.ITEMS] == [3]


@pytest.mark.parametrize(
    "prop",
    [
        {"type": "array"},
        {"type": "array", "items": {}},
        {"type": "object", "properties": {"child": {"type": "ARRAY"}}},
    ],
)
def test_missing_items(prop):
    with pytest.raises(ToolSchemaError, match=r"parameters\.demo.*items"):
        encode(prop)


@pytest.mark.asyncio
@pytest.mark.parametrize("first", [True, False])
@pytest.mark.parametrize("status", [400, 401, 403, 429, 500, 502, 503])
async def test_first_stream_error(first, status):
    async def source():
        if not first:
            yield ": keepalive\n\n"
        yield format_sse_error(RequestError(status, "missing items"))

    sent = []

    async def send(message):
        sent.append(message)

    response = _GeminiStreamResponse(source(), media_type="text/event-stream")
    await response.stream_response(send)
    assert sent[0]["status"] == (status if first else 200)
    assert b"missing items" in b"".join(m.get("body", b"") for m in sent)


def test_quota_scope_and_labels():
    import time

    from aistudio_api.application.account_orchestrator import quota_message
    from aistudio_api.application.account_rotator import AccountStats

    stats = AccountStats("a")
    pool = stats.get_model_daily("gemini-4-neon")
    pool.cooldown_until = time.time() + 60
    pool.last_limit_unit, pool.last_limit_dimension = "day", "token"
    reason = stats.cooldown_reason("gemini-4-neon")
    assert "每日 Token 额度已用尽" in quota_message("neon", 60, *reason)
    assert stats.cooldown_reason("gemini-4-hydrogen") == ("", "")
    assert AccountStats("b").cooldown_reason("gemini-4-neon") == ("", "")
    assert "短时间" in quota_message("neon", 3, "minute", "request")
    assert "每日" not in quota_message("neon", 3600, "unknown", "unknown")
    pool.cooldown_until = 0
    assert stats.cooldown_reason("gemini-4-neon") == ("", "")
