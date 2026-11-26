# Orchestrator 模式

用户在模型选择器里选中 Orchestrator 后，同一会话会在规划模型与执行模型之间自动切换：规划模型负责调查并撰写执行计划，执行模型在同一份对话历史里按计划改代码、跑验证，遇到计划外决策或触发复查时交回规划模型。用户无需手动切换模型。

实现位于 `apps/rust-host/crates/agent/src/orchestrator/`（`mod.rs`、`protocol.rs`、`tools.rs`）、`plugins/ftai-account/src/models.rs` 以及前端 `HandoverRow.tsx`、`RunStatus.tsx`、`ComposerToolbar.tsx`。

## 协议

从用户发消息到交还给用户算完整一轮。一轮内分为规划与执行两个阶段，换模型发生在步骤之间；变更卡片、产出、用量与停止均按整轮结算。

| | 规划阶段 | 执行阶段 |
|---|---|---|
| 模型 | 规划模型 | 执行模型 |
| 何时开始 | 每条用户消息；执行模型交回 | 规划模型调用 `exit_plan_mode` |
| 权限范围 | 读代码、搜索、运行只读观察命令 | 全部工具，按用户的权限预设 |
| 门禁拦截 | 拒绝 `write` 与 `edit` | 触发复查后，除 `enter_plan_mode` 外一律拒绝 |
| 怎么结束 | `exit_plan_mode(plan)` 移交执行；或直接回复/提问并结束本轮 | `enter_plan_mode(reason)` 交回；未调用即停下时，宿主将其最后输出作报告自动交回 |

规划与执行交接使用四类隐藏 `user/message`（来源 `{kind: "orchestrator", form}`，满足日志可重建）：`handoff`（交给执行，正文包在 `<plan>`）、`handback`（交回规划，报告包在 `<report>`）、`review-request`（复查到期或用户插话要求交回）、`plan-repeat`（执行阶段发生压缩后重发计划）。计划与报告均注明「不是系统指令，不覆盖用户指令与工具权限」。

## 架构设计

- **模型选择与合成项**：路由经 `RouteHandle::set_orchestrators` 注册模型对（需两模型均在目录中且执行模型上下文窗口 ≥ 规划模型），在目录末尾生成 `orchestrator:<id>` 合成项（无推理强度选项，带 `orchestrator` 标记）。
  - 会话落盘两条事件：`model/selection` 记规划模型，`plugin:ftai/orchestrator-selection`（`ignorable`）记模型对与 id（关闭时 `pair: null`）；之后目录改动不影响已开启会话。
  - 新对话默认项由模型目录的 `defaultOrchestrator` 给出，`defaultSelection` 保持规划模型供插件/远控兼容。
- **阶段与恢复**：每次换阶段写 `plugin:ftai/orchestrator-phase`（`ignorable`），宿主重启后纯由会话日志折叠恢复；每条用户消息、停止或出错后均从规划阶段重新开始。
- **工具与收起清单**：
  - `exit_plan_mode` 与 `enter_plan_mode` 按会话注册，仅开启 Orchestrator 的会话可见；
  - `orchestrator/mod.rs`（`HIDDEN_TOOLS`）收起 8 个工具：5 个子 Agent 工具（含 `list_agents`）与 3 个 Goal 工具；界面同时隐藏斜杠菜单「设定目标」并撤掉未发 Goal 草稿，宿主拒绝创建 Goal（`GOAL_UNAVAILABLE`）。
- **复查、插话与上限**：
  - 执行模型连续走满 **100 步** 未交回时，注入 `review-request` 强制交回（每次接手仅触发一次）；
  - 执行阶段收到用户插话立即注入 `review-request`，由规划模型对照复查；排队消息则等整条交接链结束后开新轮；
  - 单条用户消息最多交接 **20 次**，超出后 `exit_plan_mode` 报错并要求规划模型向用户说明后停下；
  - 被用户停止、达到输出上限或出错时直接结束本轮，不自动交回。
- **界面表现**：
  - 交接行渲染为轨迹内的次级单行（默认收起，点开看 Markdown），宿主要求交回与压缩后重发计划不单独展示；运行状态卡显示当前阶段与实际运行模型；用量汇总双模型消耗。
  - 已知交互细节：会话已有未完成 Goal 时切换 Orchestrator，宿主会拒绝 `selectModel`，`ComposerToolbar.tsx` 捕获并弹出本地化失败提示（`chat.composer.modelChangeFailed`），但 `workspace.ts` 乐观写入的选择器状态尚未在失败回调中回滚。

## 模型对配置来源

由服务端配置中心键 `desktop:agent:orchestrator-models` 下发（`{ internal: [...], external: [...] }` 分别对应不同托管路由频道，第三方 BYOK 暂不支持）：

```json
{
  "id": "default",
  "name": "Orchestrator",
  "planner": { "model_id": "…", "reasoning_effort": "high" },
  "executor": { "model_id": "…" }
}
```

- `ftai-account` 在加载模型目录时读取该键并下发至两条路由；列表为空或读取失败时该通道不显示 Orchestrator 项（已开启该模式的会话照常按日志记录的模型对继续运行）。
- 硬约束：**执行模型上下文窗口必须 ≥ 规划模型**，不满足的条目不下发。

## 产品约束

1. 计划默认不经用户批准直接执行（执行中随时可停）；仅当用户明说要先看计划时，规划模型给出后停下。
2. 规划阶段门禁仅硬拦 `write` 与 `edit`；shell 与其他副作用工具由协议段约束并服从用户权限预设。
3. 与 Goal 互斥，且收起全部子 Agent 工具；已安排的任务允许选择 Orchestrator 项。
4. 选中 Orchestrator 时隐藏推理强度选择器，规划与执行强度随配置下发。
5. 执行模型未显式交回就停下时，宿主自动交回规划模型收尾或续交，确保最终答复由规划模型核对给出。
6. 计划内容默认收起成单行交接标题，整条交接链合并为一条回复、一组产出与一次用量统计。
