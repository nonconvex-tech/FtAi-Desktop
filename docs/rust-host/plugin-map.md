# 插件归类

一方插件按职责分为**核心一方插件（Rust，静态编入宿主）**与**TS 一方插件（运行在 TS 插件进程）**两类；所有插件的界面一半均使用 React（`packages/plugins/<id>/src/client/`）。团队服务 ACN 已于 0.14.11 移出本仓库，改由插件市场的官方插件提供。

> 具体组合清单以代码真源 [`apps/rust-host/crates/host/src/lib.rs`](../../apps/rust-host/crates/host/src/lib.rs) 与 [`packages/plugins/`](../../packages/plugins/) 为准；下文给出归类准则与现行分布总览。

## 归类规则

TS 插件与核心插件拥有对等的扩展点能力（[architecture.md](architecture.md#能力对等与跨进程扩展点)），归类不看「TS 能不能做」，而看放在哪里更合适。满足以下任意一条的归为核心一方插件：

- **A. 处在 Agent 回路的关键路径上**：拦截或改判工具调用、参与每一步提示词与工具组装、订阅逐 token 流、持有会话状态或运行环境。进程内运行省去跨进程延迟，且不受 TS 插件进程崩溃影响。
- **B. 被其他插件依赖**：核心插件不依赖 TS 插件提供的服务。
- **C. 系统能力或对性能/安全敏感**：凭据、PTY、文件索引、网络栈、沙箱、本机数据库/内存只读采集、系统辅助功能操控。
- **D. 插件基础设施、旧数据导入或必达通道**：安装门禁与运行时基础设施、旧版数据导入、公告与更新。

都不满足的走 TS 插件通道。

## 核心一方插件（Rust，`apps/rust-host/plugins/`）

| 类别 | 插件 crate | 归类依据 |
|---|---|---|
| 会话与运行环境 | `sessions`、`workspace`、`workspace-changes`、`git`（含托管 worktree）、`schedule` | A：持有会话状态与工作区运行环境；`schedule` 建会话并投递任务 |
| 审批与执行 | `sandbox`、`guardian` | A：拦截工具调用与自动审查 |
| Agent 能力 | `mcp`、`skills`、`packs`、`memory`、`personalization`（见 [personalization.md](../features/personalization.md)） | A + B：每步参与组装且彼此依赖 |
| 模型工具、数据与可视化 | `providers`、`data-sources`、`web-search`、`web`、`browser`、`visualize`（见 [visualize.md](../features/visualize.md)） | A：注册模型路由、按会话收起/延迟加载工具、与主进程/沙箱协作 |
| 身份、凭据与网络 | `ftai-account`、`credentials-keyring`、`network` | B + C：被大量插件共同依赖 |
| 系统能力与本机上下文 | `files`（含原生索引）、`terminal-controller`（PTY）、`storage-usage`（[storage-usage.md](../features/storage-usage.md)）、`computer-use`（macOS ≥ 14） | C：系统 API、文件遍历、只读解密/归档与辅助功能操控 |
| 逐 token 推送与多机控制 | `remote-control`（[remote-control.md](remote-control.md)） | A：订阅 `agent/assistant-stream`，转发宿主协议、审批与提问 |
| 导入与必达通道 | `importer`（`apps/rust-host/plugins/importer/README.md`）、`announcement` | D |

注：原 0.12 的 `working-directory` 与 `tool-pwsh` 已并入 `crates/agent`，`package-policy` 已并入 `crates/plugin-packages` / `crates/plugin-host`；`update` 与 `sources` 无宿主后端，只有界面一半（见下节）。

## TS 一方插件（`packages/plugins/`）

含宿主一半的 TS 一方插件共 **6 个**：

| 插件 | 用到的核心宿主能力 |
|---|---|
| `watchlist` | 以登录身份请求 FTAI\* |
| `feedback` | 以登录身份请求\*（含 multipart）、导出会话日志\*、读日志与审计目录 |
| `market` | 不带登录头的 FTAI 请求、出网隧道代理\*、追加与查询插件记录 |
| `documents` | 注册模型工具并随能力包开关挂卸、拉起 `officecli` 子进程 |

标 \* 的能力涉及登录身份或内部宿主接口，来自仅限一方插件使用的 `@ftai/plugin-sdk-internal/host`，不向第三方开放。

另有两个纯前端包（无宿主一半）：
- `sources`（对话来源，从渲染进程会话消息计算来源，见 [chat-sources.md](../features/chat-sources.md)）；
- `update`（应用更新界面，由主进程更新器驱动）。

其余 `packages/plugins/` 下的包（`announcement`、`computer-use`、`remote-control`、`terminal-controller`）仅包含对应 Rust 核心插件的界面一半。

## Rust 核心承接的底层能力

下列能力直接实现在 `apps/rust-host/crates/`（`agent`、`llm`、`session`、`plugin-host`、`plugin-packages`），不再拆分为独立插件：

| 领域 | 能力 |
|---|---|
| Agent 回路 | Agent Loop、轮次、取消、重试、插话与排队、提问、上下文压缩、Goal、Orchestrator、子 Agent、Todo、会话标题、分叉与侧聊、编辑重发 |
| 模型层 | OpenAI Chat Completions / Responses / Anthropic Messages 流式适配、工具参数 schema 规整 |
| 工具与工作目录 | Shell 执行（bash / pwsh）、文件读写编辑、工作目录切换、附件管理、工具按需延迟加载（`tool_search`） |
| 权限与沙箱 | 权限预设（请求批准 / 替我审批 / 完全访问）、一次性审批、macOS Seatbelt / Linux bwrap 沙箱 |
| 会话与存储 | v4 会话日志读写与投影、冷启动投影缓存 |
