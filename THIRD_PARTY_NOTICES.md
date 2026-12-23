# 依赖与来源

- [AI Studio 上游](https://github.com/DeconstructedCube/aistudio-api/tree/9ad96719feda62ec8e8f04134d354974b4408618) 使用 MIT License，依据为 backend.lock 固定提交的 README。该提交未附独立 LICENSE 文件。仓库仅保存增量和家庭组新增文件，包含改动上下文。保留上游版权、许可声明和原作者致谢。
- [New API](https://github.com/QuantumNous/new-api) 使用独立服务，基线版本记录在 new-api/version.lock。未打包二进制。发布前核对所选版本的 AGPL-3.0 许可及构建文件校验值。
- 设备验证使用 @simplewebauthn/server 13.3.3，见 relay/family-device/package-lock.json。后端依赖详见组装后的 pyproject.toml、requirements.txt、web/bun.lock、waa-signer/go.mod 和 go.sum。构建签名程序还需上游构建脚本列出的本机库或匹配架构的已验证产物。

## 许可范围

本仓库自有增量代码和文档使用 [MIT License](LICENSE)。补丁上下文及上游原有代码保留其原有权利声明。组装得到的完整后端包含第三方代码，单独分发时应保留相应许可和致谢。测试人员头像由发布者提供，仅用于项目署名，权利归相应权利人。

感谢 DeconstructedCube/aistudio-api 及其 README 中列明的 Mag1cFall/AIStudio2API、Lianues/aistudio-pg-bridge、spinsnow、Camoufox 和 go-browserforge 等项目与贡献者。请参阅[固定版本上游说明](https://github.com/DeconstructedCube/aistudio-api/blob/9ad96719feda62ec8e8f04134d354974b4408618/README.md)。
