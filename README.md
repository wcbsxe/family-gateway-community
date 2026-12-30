# Family Gateway Community Edition

**1.3.0** · [MIT 许可](LICENSE) · [架构图](docs/架构.md) · [单组安装](docs/部署准备清单.md) · [双组部署](docs/双组部署.md) · [升级指南](docs/升级指南.md) · [维护与发行](docs/维护与发行.md) · [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [版本记录](CHANGELOG.md)

面向小组的自托管 Gemini 网关，提供 OpenAI 兼容入口、独立账号绑定、用量查询和管理员设备验证。

**这是源码增量包。** 后端需要按固定版本组装。包内没有运行中的服务、用户数据或可用凭据。只想阅读源码时，无需准备账号。

## 1.3.0 鼠粮收集器

成员可自愿借出 Gemini Helium 和 Gemini 4 Hydrogen 的富余额度。管理员可按人授权创作者，创作者使用独立聚合 Key，无需取得贡献者的个人 Key 或登录凭据。

- **贡献者**进入 `/pool`，选择模型、每日借出次数和自用预留比例，可随时暂停或退出。
- **管理员**进入 `/family#pool`，通过设备验证管理授权、并发、日限和模型范围。
- **创作者**把聚合 Key 用于 `GET /v1/models` 和 `POST /v1/chat/completions`。共享池优先选择空闲的合格线路，区分正常回复、仅思考、部分交付及异常。
- 每次共享生成前重新核验候选渠道的请求头转发配置。无法确认隔离时跳过对应线路。共享请求不使用贡献者的个人提示词和自动续写偏好。

从 1.2.3 升级时，先备份配置与数据库，排空请求，按 backend.lock 重新组装后端，再更新完整 Relay 和面板资源。共享池可选，无需重建原有账号绑定。启用前请配置独立密钥、巡检凭据和渠道转发，并核对每个模型别名。

[共享池部署与使用指南](docs/鼠粮收集器.md) · [升级与维护](docs/维护与发行.md)

## 白龙统一控制台

- 登录后可在同一入口管理 API 令牌、浏览模型、使用演练场、查看调用日志和家庭组用量。遇到额外身份验证时可回到原生登录页。
- 管理员新增成员与账号池管理、拓扑工作台、用量诊断、审计和到期提醒。可选节点菜单支持本地生成二维码。
- 一个入口可连接多个独立家庭组。每组生产容量可选 5、6、7 或 8，默认 5，继续实行一人一账号。
- 新增维护提示和请求排空工具。演练场标注中断的回复，默认不把未完成内容加入下一轮对话。

## 升级提醒

从 1.1.17 升级前先备份各组数据库和配置。按锁定版本重新组装后端，更新完整 Relay 目录及面板资源，检查各组管理接口白名单。不要重新初始化已有数据库。下载发行页 ZIP 可获得社区源码和中文部署文档，另需按说明组装上游。

**已知问题**　快速切组时，先前请求可能覆盖当前组的账号列表。请等列表加载完成再切组，操作前核对组名和账号。换号后若页面残留旧状态、令牌列表持续加载或意外退回登录页，请刷新并重新确认身份。

[阅读 1.2.0 升级步骤](docs/升级指南.md#从-1117-升级) · [扩展到更多组](docs/双组部署.md#扩展到更多组)

浏览器打开 `/dashboard` 进入控制台，`/family` 进入家庭组。需要原生页面时打开 `/sign-in?ui=native`。演练场发送消息会调用实际模型。管理员应使用普通成员的独立测试环境做生成验收。

### 成员请求偏好

在 `/family` 展开「请求偏好」，选择静默重试档位，或设置个人提示词。两项个人设置默认关闭。管理员可以分组停用这些功能。

| 档位 | 遇到短暂故障时 |
|---|---|
| 关闭 | 不启用静默重试 |
| 稳妥 | 签名或建连失败最多重试两次，部分路由及传输错误最多重试一次，遇到 503 直接提示 |
| 强力 | 在稳妥基础上，503 可额外等待约 10 秒、20 秒再试，最多重试两次 |

重试受剩余时间、已收到的输出及绑定状态限制。429 和 504 不自动重放。再次派发可能消耗额外额度，可在用量页查看实际尝试。

个人提示词最长 8000 字，可放在系统提示词开头、末尾或最后一条用户消息末尾。默认跳过非流式请求。保存后明文存入本组数据库，符合条件时随请求发送至上游。管理员面板只展示设置摘要。请勿填写密钥或登录凭据，切换到后台前先保存。

### 既有功能与旧版升级

- 从 1.1.15 或更早版本升级时，另请检查[成员偏好和双组面板桥](docs/升级指南.md#从-1115-升级)。

- 从 1.1.13 或更早版本升级时，请一并核对[历次升级步骤](docs/升级指南.md#从-1113-升级)，无需重新绑定账号。
- **怎样看剩余量？** 主进度条沿用上游已经返回的用量。部分请求中断后没有用量回执，面板会单列其中可估算的输入量，并给出扣除估算后的保守剩余。两项数字都仅供参考，不能据此确定上游实际扣量。
- **长时间等待后出现错误**时，普通流式后端会尽量保留首包前的错误码。若外层已经开始保活，请同时查看响应正文或流中的错误提示。

- **续期会尝试真实生成。** 原账号 Cookies 保存后，网关使用该账号发送一次 3.5 Flash Lite 短请求，可能消耗请求与 Token 额度。看到“待验证”时先确认账号状态，不要反复提交。只读体检与面板拥挤提示不发起模型调用。
- 上游持续拥挤时，面板按模型显示匿名统计。部分流式错误会附带“网关提示”正文，收到提示请删除该条提示再重试，避免将它当作模型回答续写。
- 从 1.1.10 升级请更新后端、补丁和 Relay，并核对 [超时与验收](docs/升级指南.md#从-1110-升级)。无需重建成员或重新导入账号。

- 登录态失效时，成员可在 `/family` 更新本人当前绑定账号的 Cookies。管理员可为原账号续期，包括暂停中的槽位。续期会联系上游验证邮箱，不能借此更换绑定。
- **管理员快速续期不要求设备签名**，仍需管理员登录和原账号校验。换绑、暂停和恢复继续逐次验证设备。只向自己信任的 HTTPS 实例提交凭据。
- 从 1.1.6 升级请同时更新后端、补丁和 Relay。双组须补齐[面板桥的两个续期接口](docs/双组部署.md)，否则第二组可能可以查看用量但无法续期。
- [只读体检与维护](docs/维护与发行.md)中的工具仅检查显式指定的目标。更多变化见[更新记录](CHANGELOG.md)。

## 请求如何处理

1. Node Relay 处理流式保活和家庭面板。New API 验证用户密钥、分组及渠道。
2. 渠道规则将认证身份映射到成员。Python 后端检查槽位、绑定和可用状态，再向绑定账号派发请求。
3. 后端记录派发及用量。成员查看本人统计，管理员管理绑定。额度配置是参考值，实际可用量取决于上游。

| 目标 | 从这里开始 |
|---|---|
| 阅读成员隔离逻辑 | [绑定](backend/src/aistudio_api/family/bindings.py) · [请求检查](backend/src/aistudio_api/family/request_guard.py) |
| 调整请求偏好 | [偏好与重试条件](backend/src/aistudio_api/family/prefs.py) · [面板接口](relay/family-usage.js) |
| 查看流式处理与工具兼容 | [入口](relay/router.js) · [响应处理](backend/src/aistudio_api/application/response_wrapper.py) |
| 理解额度统计 | [用量汇总](backend/src/aistudio_api/family/usage_summary.py) · [参考额度](backend/defaults/family_quota_pools.toml) |
| 自行部署 | [单组部署指南](docs/部署准备清单.md) · [配置示例](config/production.env.example) |
| 核对来源 | [依赖及许可说明](THIRD_PARTY_NOTICES.md) · [后端基线](backend.lock) · [New API 基线](new-api/version.lock) |

指南采用单组五槽示例。双组需要额外配置独立后端、可信分组、受限通信和成员名单。生产采用六槽时，在后端和单组入口同步设置 FAMILY_CAPACITY=6。入口使用 Node.js 20+。

## 两种实例

| FAMILY_PROFILE | 容量 | 规则 |
|---|---:|---|
| production | 5 至 8 | 默认五个独占成员槽位。管理账号 ID 1 不允许生成。每个成员只能绑定一个上游账号 ID，每个上游账号 ID 最多被一个成员占用，暂停期间也保留占用。 |
| testing | 10 | 可显式共享，隔离数据库和全部凭据。 |

绑定模块默认生产策略。运行时务必为后端和入口显式设置同一 FAMILY_PROFILE。配置模板见 config。显式模式缺少数据库及渠道密钥时后端拒绝启动。生产后端还必须单独提供非空的 AISTUDIO_WEB_PASSWORD。用量库使用 SQLite WAL，在线备份请参照部署清单。原上游应用的无家庭配置启动路径仅供开发。已标记的库不能切换模式；正式实例拒绝接管未标记的旧库。

生产依赖全新 New API 实例，第一个用户为角色 100 的 ID 1。普通成员显示名可由运行目录外的 FAMILY_MEMBER_NAMES 指向 UTF-8 JSON 对象，键为实际用户 ID 字符串，值为显示名。缺省显示成员编号。成员本人页沿用 New API 显示名。域名填写小写完整域名，不带协议、端口或路径。

## 目录与源码组装

- backend 为新增的后端、Vue 组件、测试和额度模板。patches/4e2c.patch 为对固定上游已有文件的改动。relay 为独立 Node 入口和设备验证。new-api/version.lock 记录兼容基线。
- 使用 Python 3.11+ 和 Git。准备包含 backend.lock 对应提交的本地上游仓库，传入 Git 工作目录。构建只读取该提交，忽略其工作区、环境变量文件及未提交内容。
- 在本仓库根目录运行下列命令。输出目录必须不存在，重复组装可指定新的纯字母数字名称。

~~~sh
git clone --no-checkout https://github.com/DeconstructedCube/aistudio-api.git ../upstream
python tools/assemble.py ../upstream --name build1
~~~

源文件生成在 .build/指定名称。维护时编辑跟踪文件，不直接编辑生成目录。还需要在组装后的 web 目录依 bun.lock 安装依赖并重新构建管理前端，上游预构建页面不含家庭组定制。使用上游 go.mod 和签名程序构建脚本准备目标平台的可执行文件。

## 开发验证

推荐在仓库根目录运行零依赖统一校验入口（详见 [CONTRIBUTING.md](CONTRIBUTING.md)）。默认依次执行暂存边界检查、工具单元测试与 Relay 测试；传入 `--build-dir` 可联动组装目录中的 `pytest`、`ruff` 与 `bun` 检查，未安装的可选工具链会清晰提示跳过原因。

~~~sh
python3 tools/verify_local.py
python3 tools/verify_local.py --build-dir .build/build1
~~~

如需首次安装组装目录和 Relay 依赖，或分步运行全部语言工具链检查，使用项目独立虚拟环境并确认 `PYTHONPATH` 指向组装后的 `src`。在 Windows 排除只适用于 Linux 的 Termux 环境断言，在 Linux 执行完整套件。Node 入口使用 `relay/family-device` 的锁文件安装，测试只使用合成数据。

~~~sh
cd .build/build1
python -m venv .venv
. .venv/bin/activate
python -m pip install -e ".[dev]"
PYTHONPATH=src python -m pytest -q -p no:cacheprovider --tb=no
ruff check src/aistudio_api/family src/aistudio_api/api/routes_family_admin.py tests/unit/test_production_profile.py tests/unit/conftest.py ../../tools
cd web
bun install --frozen-lockfile
bun run lint
bun run type-check
bun run build
cd ../../..
npm ci --prefix relay/family-device
node --test relay/tests/*.test.js
~~~

## 当前边界

新部署请读[部件清单与手工部署顺序](docs/部署准备清单.md)。首次建库、绑定与生成渠道规则使用已有 Python 接口。公网和 SSH 换绑界面只操作已有绑定。请勿把未初始化的应用直接开放到公网。仅全新实例需要重新验收设备登记、账号隔离、签名程序及域名链路。既有实例禁止重复初始化。

仅使用自己有权使用的账号。不要提交登录态、数据库、密钥或请求正文。发布前执行 `python tools/check_release.py`，并人工审阅公开内容。

## 测试人员

感谢四位测试人员参与日常试用、复现问题并反馈使用体验。

| <img src="docs/testers/tester-1.png" width="88" alt="沉沉沉"> | <img src="docs/testers/tester-2.png" width="88" alt="鼠鼠"> | <img src="docs/testers/tester-3.png" width="88" alt="月言"> | <img src="docs/testers/tester-4.png" width="88" alt="污鸭"> |
| :---: | :---: | :---: | :---: |
| 沉沉沉 | 鼠鼠 | 月言 | 污鸭 |

## 许可与致谢

社区版自有代码与文档采用 [MIT](LICENSE) 许可。测试人员头像仅用于署名展示，未纳入代码许可。上游项目和外部服务的许可与致谢见[第三方说明](THIRD_PARTY_NOTICES.md)。
