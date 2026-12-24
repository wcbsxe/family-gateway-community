"""Map common English upstream/transport errors to concise, actionable Chinese notices."""

from __future__ import annotations

import re

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")


def humanize_error(status: int, message: str) -> str:
    """Translate common non-Chinese upstream errors without leaking raw internals."""
    text = message.strip() if isinstance(message, str) else ""
    low = text.lower()

    # 0. Internal WAA signer / proof minting errors (may contain mixed Chinese/English)
    if any(
        k in low
        for k in (
            "waa-signer",
            "waa worker",
            "spidermonkey",
            "local proof minting",
            "getloggingcontext",
        )
    ):
        return "上游签名握手超时或临时波动，请稍等几秒重试。"

    if text and _CJK_RE.search(text):
        return text

    # 1. Safety / content policy / recitation blocks
    if any(
        k in low
        for k in (
            "prohibited_content",
            "harm_category",
            "blocklist",
            "recitation",
            "content policy",
        )
    ) or (
        "safety" in low
        and any(w in low for w in ("block", "filter", "policy", "violat"))
    ):
        return "本次内容触发了 Google 安全策略拦截，建议调整措辞或删改敏感片段后重试。"

    # 2. Expired login / unauthenticated
    if status == 401 or any(
        k in low for k in ("expired", "unauthenticated", "import fresh cookies")
    ):
        return "Google 登录状态已过期，请打开 /family 页面自助更新本人 Cookies 后再试。"

    # 3. 503 overloaded / temporarily unavailable
    if status == 503 or any(
        k in low
        for k in (
            "overloaded",
            "high demand",
            "service unavailable",
            "temporarily unavailable",
            "stale session",
        )
    ):
        return "上游模型当前访问拥挤，请等待 30 秒左右重试，或先切换其他模型。"

    # 4. 429 rate limit / quota exhaustion
    if status == 429 or any(
        k in low
        for k in ("resource_exhausted", "rate limit", "quota", "too many requests")
    ):
        return "上游触发频率或额度限制，请稍等片刻再试，或先切换其他模型。"

    # 5. 403 region / permission denied
    if any(
        k in low
        for k in ("region", "country", "location", "not supported in your")
    ):
        return "上游提示当前节点地区暂不支持该服务，请联系管理员检查出口线路。"
    if status == 403 or "permission_denied" in low:
        return "上游拒绝本次访问（可能是账号套餐或权限受限），请联系管理员查看。"

    # 6. Context too long / payload too large
    if status == 413 or any(
        k in low
        for k in (
            "exceeds the maximum number of tokens",
            "token count",
            "context length",
            "request payload size",
            "too large",
        )
    ):
        return "当前对话上下文过长，超出模型单次上限，建议新建对话或精简历史消息后重试。"

    # 7. 400 tool turn order / thinking level / generic invalid argument
    if "function call turn" in low:
        return "对话历史中的工具调用顺序异常，请删除出错的工具消息楼层或新开对话再试。"
    if "thinking level" in low or "thinking_level" in low:
        return "当前思考档位不受该模型支持，请切换其他思考档位或使用默认设置。"
    if status == 400 or "invalid_argument" in low:
        return "请求参数或历史消息格式不被上游接受，建议检查客户端设置或新开对话重试。"

    # 8. 504 / timeouts
    if status == 504 or any(k in low for k in ("deadline", "timed out", "timeout")):
        return "等待上游响应超时，建议缩短上下文、降低思考强度或稍后重试。"

    # 9. 500 / 502 / transient transport disconnects
    if status in (500, 502) or any(
        k in low
        for k in (
            "internal",
            "connection",
            "transport",
            "eof",
            "broken pipe",
            "reset by peer",
        )
    ):
        return "上游服务临时波动或连接中断，请稍等片刻重试。"

    return text or message
