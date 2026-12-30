## 变更说明

<!-- 请简要说明本次修改的背景、目标及主要改动内容 -->

## 关联 Issue

<!-- 如有相关 Issue，请填写：Closes #123 -->

## 本地验证

请勾选并说明已执行的本地验证命令：

- [ ] `python3 tools/verify_local.py`
- [ ] `python3 tools/check_release.py --index-only`
- [ ] `python3 -m unittest discover -s tools -p "test_*.py"`
- [ ] `node --test relay/tests/*.test.js`（如涉及 Relay 改动）
- [ ] `python3 tools/verify_local.py --build-dir <组装目录>`（如涉及组装后端或前端改动）

## 公开发布边界核对

- [ ] 已确认未包含真实账号 Cookies、密钥、数据库、生产域名、公网 IP 或聊天正文
- [ ] 已确认未引入 `.local/`、`.env`、符号链接或未登记的二进制/隐藏文件
- [ ] 若修改了文档标题或目录结构，已同步更新相关跨文档链接与锚点
- [ ] 已人工审阅 `git diff --cached` 及提交署名信息
