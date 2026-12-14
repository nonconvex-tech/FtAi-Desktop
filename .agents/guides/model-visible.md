# 模型可见文本检查

适用于 FtAi 运行时发送给模型的内容，包括子 Agent、Goal、压缩、标题、Guardian 审查提示词，工具与参数说明，权限和运行环境，插件、MCP、内置 Skill，工具结果和错误中的指引。路径相对开源仓根目录。

## 写入前核对

- 工具的用法归工具说明，跨工具的用法归所属插件，运行环境归持有对应状态的插件。其他位置只提工具名。改联网、审批、沙箱或文件交付等跨插件约定时，一并核对相关段落与工具说明。
- 产品写作 FtAi。不得出现 DSH 等旧名、第三方产品名、插件名和内部术语（如 harness、rollout、策略插件名、内部包名）。用户自己安装的 MCP 与 Skill 名称不受此限。
- 只写模型能执行的动作。每句一个指令，动作在前，理由在后，避免嵌套条件和双重否定，确保轻量模型也能执行。工具名、描述、参数 schema 总计不超过 4000 字符。共用参数说明保持简短，长流程放入 Skill 或资源。
- 核对只读、工作区可写、替我审批、完全访问等预设，以及托管和第三方模型路由、macOS 和 Windows 差异。每种条件只给一套适用说明，不适用时返回空串。权限名用运行环境里的称呼。工具、参数与取值必须在当前条件下可见。
- 相邻能力（如 `present` 和 `send_file`、`web_fetch` 和内置浏览器）双向说明选择条件。读网页或取网上数据优先用 `web_search`、`web_fetch` 和内置浏览器。缺少 `web_search` 时才用浏览器打开搜索引擎。bash 出网只用于命令自身需要联网的情形，如装依赖、拉 Git 或调用联网 CLI。

## 语言与来源

- 宿主及插件注入的系统提示词、环境、工具说明和内部提示词只维护英文。`apps/rust-host/crates/agent/src/prompt.rs` 中的 `PERSONA` 决定身份，后接宿主固定的 `REPLY_LANGUAGE`。插件可换身份，不能改回复语言规则。
- 作为用户消息发出的完整提示词按语言存放于 `packages/client/app/src/client/prompts/` 或插件自己的 `prompts/`。中文和英文内容对应，不拆成零散 UI 翻译键。`/init` 按当前生效语言选择提示词，明确要求生成同语言的 `AGENTS.md`，保留原始命令、路径、标识符与项目专名。
- 改内置提示词时同时执行[国际化要求](../../AGENTS.md#国际化要求)，包括构建和语言热切换检查。新增可见输入时配套可重建它的会话事件。

## 自动化守卫

跑受影响 crate 或包的测试，再手动运行以下集成守卫。用例标记了 `#[ignore]`，常规 CI 不跑。

```sh
cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-host --test model_visible -- --include-ignored
```

[守卫实现](../../apps/rust-host/crates/host/tests/model_visible.rs)使用真实宿主组合、未登录状态与本机模型网关，覆盖各权限预设。它采集系统提示词、工具定义、运行环境、工作区说明与标题请求，并补查已注册但未发出的工具和 Guardian 审查提示词。核对字段名与字符串中的禁用词、可见的 snake_case 工具名与参数取值、单工具字符预算等。禁用词与例外只在该文件维护，变更写明理由，不为通过检查放宽。

## 实际会话

涉及 TS 插件、MCP 服务器、Skill（含内置）或工具结果时，守卫无法覆盖实际内容。改到这些内容或改变模型行为的说法时，另按[走查指南](walkthrough.md)验证。

1. 至少覆盖改到的权限预设与模型路由，使用 DeepSeek Flash 复现一次相关场景。
2. 只在走查目录用 `zstd -dc` 读取 `<FTAI_HOST_HOME>/sessions/<工作区>/<会话 id>/session.v4.jsonl.zstd` 中的相关记录。`system/message` 是系统提示词，`request/header` 带工具清单，`source.kind` 为 `runtime-context` 的 `user/message` 是运行环境。
3. 对照实际发出的内容核对工具可用性和指令一致性，结果中写明模型与预设，不输出凭据或完整会话。
