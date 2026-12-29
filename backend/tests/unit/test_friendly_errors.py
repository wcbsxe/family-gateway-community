import json

import pytest

from aistudio_api.api.sse import format_sse_error
from aistudio_api.application.error_classifier import classify_gemini_error_payload
from aistudio_api.domain.errors import RequestError, SessionExpiredError
from aistudio_api.family.friendly_errors import humanize_error
from aistudio_api.family.request_guard import DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL
from aistudio_api.family.sessions import current


@pytest.mark.parametrize(
    ("status", "raw", "expected_fragment"),
    [
        (503, "This model is experiencing high demand. Please try again later.", "拥挤"),
        (429, "RESOURCE_EXHAUSTED: rate limit exceeded", "频率或额度"),
        (401, "All accounts have expired sessions. Please import fresh cookies.", "/family"),
        (403, "User location is not supported in your region.", "地区"),
        (403, "PERMISSION_DENIED: insufficient tier", "套餐或权限"),
        (400, "Blocked due to PROHIBITED_CONTENT safety policy", "安全策略"),
        (400, "The input token count exceeds the maximum number of tokens", "上下文过长"),
        (400, "Please ensure that function call turn comes immediately after a user turn.", "工具调用顺序异常"),
        (400, "Thinking level MINIMAL is not supported for this model.", "思考档位"),
        (400, "INVALID_ARGUMENT: malformed field", "参数或历史消息格式"),
        (504, "Deadline exceeded while waiting for response", "超时"),
        (502, "Transport connection reset by peer", "临时波动"),
        (500, "", "临时波动"),
        (200, "已经是中文提示，不要覆盖", "已经是中文提示，不要覆盖"),
        (418, "some uncommon upstream detail", "some uncommon upstream detail"),
        (
            502,
            'Local proof minting failed: 初始化 SpiderMonkey WAA Worker 失败: 读取官网日志上下文: Post "https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GetLoggingContext": CORS 预检: context deadline exceeded',
            "签名握手超时或临时波动",
        ),
        (
            502,
            "Local proof minting failed after 2 attempts: waa-signer IPC 请求超时 (proof.mint)",
            "签名握手超时或临时波动",
        ),
        (
            504,
            DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL,
            DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL,
        ),
    ],
)
def test_humanize_error_categories(status, raw, expected_fragment):
    out = humanize_error(status, raw)
    assert expected_fragment in out
    if expected_fragment == "签名握手超时或临时波动":
        for leaked in ("SpiderMonkey", "GetLoggingContext", "waa-signer"):
            assert leaked not in out


def test_classifier_only_humanizes_inside_family_context():
    err = RequestError(503, "The service is currently overloaded")
    code_raw, msg_raw, st_raw = classify_gemini_error_payload(err)
    assert code_raw == 503
    assert "overloaded" in msg_raw
    assert st_raw == "UNAVAILABLE"

    expired = SessionExpiredError("expired")
    _, exp_raw, _ = classify_gemini_error_payload(expired)
    assert "expired sessions" in exp_raw

    token = current.set(object())
    try:
        code_fam, msg_fam, st_fam = classify_gemini_error_payload(err)
        assert code_fam == 503
        assert "拥挤" in msg_fam
        assert st_fam == "UNAVAILABLE"

        _, exp_fam, _ = classify_gemini_error_payload(expired)
        assert "/family" in exp_fam

        sse = format_sse_error(err)
        assert sse.startswith("data: ")
        payload = json.loads(sse[6:].strip())
        assert payload["error"]["code"] == 503
        assert "拥挤" in payload["error"]["message"]

        timeout_err = RequestError(504, DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL)
        code_to, msg_to, _ = classify_gemini_error_payload(timeout_err)
        assert code_to == 504
        assert DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL in msg_to
        assert humanize_error(504, DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL) == DEFAULT_FIRST_TOKEN_TIMEOUT_DETAIL
    finally:
        current.reset(token)
