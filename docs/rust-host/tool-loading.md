# 工具的按需加载

开着大型 MCP 服务器（如 FtShare）或内置重型工具集（浏览器、电脑操控）时，每次请求都携带全部工具的完整 schema 会大幅膨胀上下文。本文定义哪些工具延迟加载、模型如何通过 `tool_search` 拿到完整定义，以及该机制与会话日志、分叉、子 Agent 和 prompt cache 的不变量约束。

实现位置：`crates/agent/src/{deferred.rs,registry.rs,turn.rs}`、`plugins/mcp/src/{prompt.rs,connection.rs}`、`plugins/browser/src/lib.rs`、`plugins/computer-use/src/lib.rs`。

## 判定规则

工具按注册方式分为三类（`ToolRegistry`，共用同一命名空间）：

1. **常驻工具（`register`）**：每一步直接放进请求的 `tools` 列表。
2. **始终延迟的内置工具（`register_deferred`，`Deferral::Always`）**：无论总工具体积大小，均默认不进首步 `tools`，经 `tool_search` 加载后再出现：
   - **内置浏览器 / Chrome（`plugins/browser`）**：仅 `browser_open` 与 `browser_tabs` 常驻，其余 16 个（开启 Chrome 扩展时 17 个）`browser_*` 工具全部 `register_deferred`；
   - **电脑操控（`plugins/computer-use`）**：全部 15 个 `computer_*` 工具均 `register_deferred`；
   - 由 `crates/host/tests/model_visible.rs` 断言首步请求不包含 `browser_click` 与 `computer_list_apps`。
3. **按门槛延迟的 MCP 工具（`register_deferrable`）**：由 `crates/agent/src/deferred.rs` 的两个常量决定是否延迟：
   - **总量门槛 `TOTAL_THRESHOLD = 40_000` 字符**（定义字符为 `{name, description, parameters}` 紧凑序列化长度）：所有 MCP 服务器的工具定义总和不超过门槛时，MCP 工具全部常驻；
   - **单服务器额度 `GROUP_QUOTA = 20_000` 字符**：总量超过门槛时，仅延迟定义总和超过额度的服务器，其余小服务器照常直接发送。
   - 等于门槛或等于额度均不算超过；判定只看当前已注册的完整 MCP 工具清单，与 agent 收起清单或会话已加载状态无关；同一服务器的工具要么整组延迟、要么整组常驻。

**零开销回退**：当没有任何延迟工具（既无 `Always` 延迟工具可见，也无 MCP 服务器超过门槛）时，请求不注入 `tool_search` 与延迟说明，与无此机制时逐字节一致。

## 每一步的工具组装顺序

每一步发给模型的 `tools`（记录于 `request/header`）顺序固定，以最大化 prompt cache 命中：

1. 常驻工具（含未被延迟的 MCP 服务器工具）与 `tool_search`（当 agent 看得到任何延迟工具时出现），合并按名字排序；
2. 已加载的延迟工具，**按首次加载的时间顺序追加在末尾**（新加载不重排前部）。

`tool_search` 不经注册表、不受收起影响，名称为保留字，拒绝其他插件注册同名工具。

## 已加载集合（纯由会话日志推导）

已加载集合是会话日志中出现过的以下工具名，与「此刻处于延迟且当前 agent 可见」的工具取交集，按首次出现排序：

1. `tool/result.meta.loadedTools`：`tool_search` 返回并写入的元数据；
2. `tool/call.name`：历史直接调用过的工具（含未加载先调、旧会话直接调过的工具、或服务器从常驻变为延迟前的调用）。

- 扫描整份会话日志而非压缩后表层，**上下文压缩不会让已加载工具丢失**；
- 不新增会话事件类型，复用 `tool/result.meta` 私有字段；
- 若某 MCP 服务器从延迟切回常驻，其工具直接进入常驻段，不再受已加载集合影响。

## `tool_search` 与未加载直调兜底

- 参数：`query`（必填）、`max_results`（可选，默认 5，上限 20）：
  - `select:名字1,名字2`：按精确名称一次加载多个；
  - 其余视为关键词检索：命中名字 +2 分、命中描述 +1 分（大小写不敏感，中文按相邻两字 bigram 切分），同分按名称排序取前 `max_results` 个。
- 结果仅列出加载成功的名字（不重复粘贴完整 schema，下一请求会自动附带在 `tools` 末尾）；`meta` 写入 `{ "loadedTools": [...] }`。
- **未加载直接调用**：模型在 `tool_search` 前直接调用延迟工具时，不执行工具体，返回错误码 `TOOL_NOT_LOADED` 并提示定义已加载、可按定义重试——按日志推导规则第 2 条，该次 `tool/call` 本身已将其纳入已加载集合。

## 系统提示词中的 MCP 一节

- 存在被延迟的 MCP 服务器时，系统提示词注入 `mcp-deferred` 说明段，被延迟服务器在开局仅展示**一句话介绍**（首个非空行第一句或 `serverInfo` 的 description/title，上限 200 字符）与该服务器全部工具名列表（`Deferred tools: ...`）。
- 该服务器一旦有任一工具被加载，系统提示词即将其替换为完整说明，并在后续轮次持续保留（不被压缩清除）。
- **说明长度限制**：
  - 连接阶段接收上限：`connection.rs` 的 `maxInstructionBytes`（32 KiB），超出时连接失败；
  - 注入系统提示词上限：`plugins/mcp/src/prompt.rs` 的 `bound_instructions` 将单服务器进入系统提示词的说明截断至 **`MAX_INSTRUCTIONS_CHARS = 1_000` 字符**，避免个别服务器的冗长说明撑爆系统提示词预算。

## 架构不变量

- **日志可重建**：每步工具表记于 `request/header`（变化才写），系统提示词记于 `system/message`，已加载集合纯由日志推出，进程重启与续聊行为一致。
- **分叉与侧聊**：分叉复制源会话到分叉点的事件，自然继承已加载集合，之后各自独立加载。
- **子 Agent**：`subagent` 启全新会话，从零按需加载；`subagent_fork` 继承父会话截至分叉点已加载的工具；子 Agent 新加载的工具不回流父会话。
- **Prompt Cache**：常驻工具、`tool_search` 与延迟索引在会话中稳定；仅在首次加载新工具（末尾追加 + 对应 MCP 展开说明）或服务器连断/插件启停改变延迟判定时刷新请求前缀。

## 刻意不做

- **按服务器手动 `alwaysLoad` 开关**：先用统一门槛 + 显式 `register_deferred` 控制，避免增加用户配置负担。
- **厂商私有原生 tool search（Anthropic `defer_loading` / OpenAI Responses 原生检索）**：需统一覆盖账号托管路由与各类第三方 Chat Completions 提供方；未来若在单路由优化，仅在 `crates/llm` 翻译层处理，不改会话日志。
- **通用「代调用」代理工具**：保持真实工具名落盘，确保审批卡、MCP App 卡片与错误归因无需二次拆包。
