# 0.12 兼容保留项与禁用词守卫

0.12 时期的宿主旧名（`dsh` / `deepseek-harness`）已从全部模型可见文本、界面文案与对外 SDK 中清除。本文记录因数据格式兼容或开源许可而必须保留的内部标识、清理前提以及自动化守卫位置。

## 自动化守卫（CI 强制）

1. **模型可见文本守卫**（`apps/rust-host/crates/host/tests/model_visible.rs`）：真实组合宿主遍历各权限预设，检查系统提示词、工具定义、运行时上下文、工作区说明与标题请求，命中 `FORBIDDEN` 禁用词即失败。
2. **界面文案守卫**（`tests/i18n-messages.test.ts`）：遍历核心与插件中英文消息以及插件 `locale/*.json`，禁止出现 0.12 宿主旧名。

## 允许保留的兼容与许可项

| 字样 | 源码位置 | 保留原因 | 可删除时机 |
|---|---|---|---|
| v4 会话格式内部值（如 `dsh-session-title-llm`） | `crates/agent/src/title.rs`、`crates/agent/tests/fixtures/session-shapes.json` | 兼容原地读取用户磁盘上 0.12 写出的冻结 v4 会话（2026-11-18 起已停止支持降级回装 0.12.5） | 长期保留（只读兼容） |
| Windows 写锁命名信号量 `Local\dsh-session-lock-` | `crates/session/src/lock.rs` | 避免与残留 0.12 进程同时写同一会话目录 | 确认彻底无 0.12 并存后 |
| `cordis.patch.yml` 行名 `@deepseek-ai/dsh-llm-pi-ai`、`@deepseek-ai/dsh-agent-default-model` | `crates/agent/src/models.rs`、`plugins/{providers,importer}`、`crates/profile` | 原地读写用户已有 profile 文件中的旧行名 | 迁出旧 profile 格式后 |
| 旧临时目录前缀 `dsh-spill-` | `crates/agent/src/spill.rs` | 清理 0.12 遗留临时目录 | 不再支持从 0.12 直接升级后 |
| 历史会话路径识别（`$DSH_HOME/AGENTS.md`、`~/.dsh/AGENTS.md`、`$DSH_AGENTS_HOME/AGENTS.md`） | `crates/agent/src/instructions.rs`（`display_directory`） | 历史会话续聊时仍识别为用户全局指令路径 | 不删 |
| 会话提及旧前缀 `dsh-session:` | `packages/client/app/src/client/lib/markdown-links.ts` | 渲染历史会话正文中的旧提及链接 | 不删 |
| 终端旧存储键前缀 `dsh.terminal.` | `packages/plugins/terminal-controller/src/client/legacy-storage.ts` | 迁移 0.13.0 之前存储的终端偏好 | 不再支持从 0.13.0 直接升级后 |
| 环境变量回退读取 `DSH_AGENTS_HOME`、用户终端注入 `DSH_SESSION_ID`、过滤 `DSH_` 前缀 | `crates/host/src/lib.rs`、`plugins/terminal-controller/src/controller.rs`、`crates/agent/src/shell/process.rs` | 兼容用户已有启动环境与终端脚本，并阻止遗留 `DSH_*` 泄漏给模型 | 公告弃用后可删前两项；过滤留着无害 |
| `@deepseek-ai/dsh-*` 与 `package.json` 的 `dsh` 字段识别 | `packages/plugin-host-api/src/porting.ts`、`packages/plugin-sdk/src/migrate.ts`、`packages/plugin-runtime/conformance/legacy` | 0.12 → SDK 2.0 迁移工具与对照表依赖 | 不再维护 0.12 插件迁移后 |
| `deepseek-harness` 开源出处说明 | `apps/rust-host/crates/host/src/shell_env.rs` | MIT 许可证要求保留版权出处 | 不删 |
