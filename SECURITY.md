# 安全策略

感谢你协助维护 Family Gateway Community Edition 的安全性。本仓库仅包含面向公开分发的源码增量与文档，不包含运行中的服务或任何可用凭据。

## 漏洞私下披露流程

如果发现潜在安全漏洞（例如权限绕过、成员隔离失效、设备签名校验缺陷、受限桥越权或凭据泄露风险），**请勿在公开 Issue、讨论区或 Pull Request 中直接公开细节**。

请通过以下私下渠道提交报告：

1. 使用 GitHub 仓库的 [Private Vulnerability Reporting（私密安全公告）](https://github.com/wcbsxe/family-gateway-community/security/advisories/new) 提交漏洞详情。
2. 报告中请尽量包含：受影响的社区版版本号（见 `VERSION`）、部署形态（单组 / 双组 / 多组）、复现步骤或最小合成复现样例、预期与实际行为，以及潜在影响范围。

维护者会在收到报告后尽快确认受理、评估影响并协调修复与披露节奏；修复合入前请勿公开利用细节。

## 凭据脱敏要求

无论是公开反馈还是私下安全报告，请严格遵守以下脱敏要求，**切勿发送或粘贴**：

- Google 上游账号 Cookies、登录态 JSON（`cookies` / `storage_state`）或真实账号邮箱。
- `AISTUDIO_FAMILY_CHANNEL_KEY`、`family-control` 控制密钥、`AISTUDIO_WEB_PASSWORD`、`SESSION_SECRET`、`pool-secret`、`pool-channel-audit-token` 或成员 API Key。
- 生产环境 `family.db`、New API 数据库、`device.json`、`key-pool.json`、私有 `config.yaml` 或包含成员真实对话的请求与响应正文。
- 真实生产域名、公网 IP、SSH 私钥或主机别名清单。

排障与报告时请仅提供版本号、脱敏后的状态码、组件日志摘要与合成复现数据。

## 疑似秘密泄露的应急处理

如果不慎在本地提交、补丁或公开记录中暴露了真实密钥或登录态：

1. **立即停止发布与推送**，优先撤销或轮换已暴露的凭据、API Key、会话与上游登录态。
2. 仅从最新提交中删除敏感文本**无法清除历史提交记录**；推送前务必重写清理并重新运行 `python3 tools/check_release.py` 检查完整本地历史。
3. 切勿将包含真实秘密的报错截图或补丁贴入公开讨论区。

## 响应范围

- **在范围内**：本仓库自有代码与配置边界，包括 `backend/src/aistudio_api/family/`、`relay/`、`patches/`、`tools/` 及相关安全文档。
- **不在范围内**：上游项目（`aistudio-api`、`new-api`）自身原生缺陷、第三方运行环境或部署者自行修改的主机防火墙、反向代理与运维凭据管理问题；涉及上游组件本身的漏洞请同步向上游安全渠道反馈。
