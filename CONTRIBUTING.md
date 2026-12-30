# 贡献指南

欢迎向 Family Gateway Community Edition 提交缺陷反馈、文档改进与代码 Pull Request。本仓库是严格控制公开发布边界的社区源码增量包，提交前请先阅读以下规范。

## 分支与提交规范

- 使用完整克隆并保持 `main` 的线性历史，仅在社区仓库建立新的特性或修复分支。
- 不要添加私有或内部仓库作为远端，不要合并私有分支，也不要直接复制外部运行目录。
- 提交记录请使用公开署名与 GitHub 提供的 `users.noreply.github.com` 邮箱，并核对 Author 与 Committer 两项身份。
- 不要直接编辑 `.build/` 组装目录中的生成文件；维护改动应提交在跟踪的 `backend/`、`relay/`、`patches/`、`tools/`、`docs/` 或配置模板中。
- 测试用例必须使用合成数据，禁止提交真实账号、Cookies、数据库、私钥、生产域名或聊天正文。

## 公开发布边界（`tools/check_release.py`）

本仓库通过 `tools/check_release.py` 强制约束可公开的文件路径与内容：

- 仅允许白名单内的顶层文件（如 `README.md`、`CONTRIBUTING.md`、`SECURITY.md`、`LICENSE`、`VERSION`、`CHANGELOG.md`、`THIRD_PARTY_NOTICES.md`、`backend.lock`）、精确登记的配置文件与 `.github/` 协作模板，以及规定目录下的文本源码与文档。
- 默认拒绝 `.local/`、`.env`、符号链接、子模块、未知二进制文件、未登记的隐藏目录（如未授权的 `.github/` 文件）以及敏感目录名（`accounts`、`credentials`、`data`、`node_modules`、`runtime`、`private`）。
- 自动扫描常见凭据、私钥、会话 Cookie、JWT、非示例邮箱、公网 IPv4、本机用户路径与本机 `.local/exclude.txt` 中的自定义排除词。

提交代码前，请在本机暂存改动并运行检查，同时人工审阅 `git diff --cached`。

## 本地校验步骤

在仓库根目录运行统一校验入口（仅依赖 Python 3.11+ 标准库）：

~~~sh
python3 tools/verify_local.py
~~~

默认会依次执行：

1. `tools/check_index.py`：检查已暂存文件的路径白名单与敏感内容规则。
2. `python3 -m unittest tools/test_check_release.py`：运行发布边界单元测试。
3. `node --test relay/tests/*.test.js`：当本机已安装 Node.js 20+ 且完成 `npm ci --prefix relay/family-device` 时执行 Relay 测试。

如已按 [README](README.md#目录与源码组装) 组装后端并安装对应开发依赖，可传入 `--build-dir` 联动执行组装目录中的 `pytest`、`ruff` 与 `bun` 前端检查：

~~~sh
python3 tools/verify_local.py --build-dir .build/build1
~~~

提交后、发起 Pull Request 前，建议再运行完整历史校验：

~~~sh
python3 tools/check_release.py
python3 -m unittest discover -s tools -p "test_*.py"
~~~

## 文档与跨链接规范

- 修改或拆分 `docs/` 中的标题时，请同步检查 `README.md`、`CHANGELOG.md` 与其他 `docs/*.md` 中的锚点引用。
- 排障命令和示例日志必须遵守只读与脱敏原则，不得在示例或反馈中泄露任何真实密钥、Cookies 或聊天正文。

## 安全问题

若发现安全漏洞或疑似凭据泄露，请勿在公开 Issue 或 Pull Request 中披露，详见 [SECURITY.md](SECURITY.md)。
