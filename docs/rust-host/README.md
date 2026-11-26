# Rust 宿主

> 开发入口与验证命令见根目录 [`AGENTS.md`](../../AGENTS.md)。

0.13 起桌面端后端为自研 Rust 宿主（`apps/rust-host`），本目录仅维护**现行生效**的架构、契约、工具与协议规范。

| 文档 | 内容 |
|---|---|
| [architecture.md](architecture.md) | 进程模型、daemon 接替语义、插件框架与开关、跨进程扩展点、Agent 核心与 LLM 协议层、会话存储、界面插件启动图与 `/client/events` |
| [plugin-contract.md](plugin-contract.md) | 插件契约（SDK 2.x）：服务、扩展点、插槽、设计 token、公开接口、依赖与版本规则；其中的表由 `node scripts/build/plugin-contract-doc.mjs` 生成并经 CI 守卫 |
| [plugin-capabilities.md](plugin-capabilities.md) | 插件能力声明与按插件授权（共 12 项：9 敏感 + 3 危险，含 `ftshare.token`）与未上架包强提示 |
| [plugin-react-porting.md](plugin-react-porting.md) | 插件 React 界面开发指南：正式入口、新建构建、状态/文案隔离、生命周期与验收 |
| [porting-guide.md](porting-guide.md) | 将 0.12 插件迁移至 SDK 2.x 的步骤与自动生成的 255 项对照表 |
| [plugin-map.md](plugin-map.md) | 一方插件归类准则（A–D）以及 Rust 核心插件、TS 一方插件与底层 crate 的现行分布 |
| [tool-loading.md](tool-loading.md) | 工具按需延迟加载：内置延迟工具（`browser`、`computer-use`）、MCP 门槛/额度、`tool_search`、MCP 说明截断与 prompt cache 约束 |
| [web-tools.md](web-tools.md) | 联网工具分工：`web_search`、`web_fetch` 与浏览器各管什么、失败换路与截图落盘约束 |
| [orchestrator.md](orchestrator.md) | Orchestrator 模式：双模型规划/执行自动切换协议、日志折叠恢复、配置来源与产品约束 |
| [remote-control.md](remote-control.md) | 远程控制架构与协议：开关与配对、添加码接入、43 个 `Caller::Controller` 白名单方法、桌面控制端路由与 `4000 replaced` 退避 |
| [cli.md](cli.md) | 命令行工具 `ftai`：无桌面环境安装、命令集、无人值守远程控制、设备登录与外部应用 `ftai app` 约束 |
| [dsh-removal.md](dsh-removal.md) | 0.12 旧名兼容保留项清单与 CI 禁用词守卫（`model_visible.rs`、`i18n-messages.test.ts`） |
