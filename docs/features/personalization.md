# 个性化

目标：参考 Codex 的「个性化」做一个设置页，覆盖记忆、风格和语气、亲切与热情程度、表情符号、标题和列表、自定义指令与网页搜索开关。「关于你」暂不做。

## 决策

| 项 | 决定 |
|---|---|
| 位置 | 设置侧栏「通用」组，常规之后；页面顶部含「默认 Agent 预设」（`<AgentPresetGroup />`），其下依次为自动记忆、风格与特征、自定义指令、新对话默认联网 |
| 基础风格 | 五档：默认、专业、友好、直率、高效 |
| 四项特征 | 亲切、热情、标题和列表、表情符号，各分「更少 / 默认 / 更多」 |
| 生效时机 | 下一步起生效，进行中的对话也跟着变（这个对话的提示词缓存失效一次） |
| 作用范围 | 主对话与侧聊；子 Agent、Guardian 审查、标题生成与压缩不带 |
| 设置存在哪 | 宿主数据目录，桌面端、`ftai run`、远程控制发起的对话用同一份 |
| 自定义指令 | 编辑宿主数据目录的 `AGENTS.md`，即工作区说明里用户全局的那一层；`/init` 亦统一生成 `AGENTS.md` |

## 产品约束

实现里自行定下、影响用户可见结果的约束：

| 约束 | 取值 | 原因 |
|---|---|---|
| 风格项的默认值 | 全部「默认」；全部为默认时系统提示词里没有风格段 | 不改变没碰过设置的用户的回复 |
| 设置文件写坏 | 宿主按默认生效，设置页照实显示默认值并提示原因；重新选择一项即整份覆盖 | 不猜用户选了什么 |
| 个人指令长度 | 最多 8000 个字符（按 Unicode 字符计） | 工作区说明整条消息 64 KiB 预算，超出时最先略去个人这一层；8000 字（中文约 24 KB）给项目说明留出余地 |
| 清空个人指令 | 删除 `AGENTS.md` 文件 | 没有文件就没有这一层，不留空文件 |
| 个人指令是链接 | 能读出内容，保存时拒绝并提示去编辑它指向的文件 | 不替换用户自己链接过去的文件 |
| 共享目录的说明 | `~/.agents/AGENTS.md` 有内容时，编辑页提示它也对所有对话生效；不在这里编辑 | 那份文件别的工具也在用 |
| 管理记忆的范围 | 包含当前账号级全局记忆（未登录时使用本地默认槽 `local`，登录后按用户 id 隔离）与本机绑了文件夹的项目；远程设备上的项目与不属于项目的对话不列出 | 账号全局记忆跨项目共享，项目记忆按本地文件夹隔离 |
| 删除记忆 | 单条在查看弹窗里直接删；「全部删除」要确认；都不受自动记忆开关影响 | 关掉记忆后也要能清理 |
| 记忆整理 | 支持后台定期整理（默认开启，按冷却期 + 条目数 + 写入次数克制触发，并带净删除比例熔断）与设置页手动整理（审阅预览确认后再落盘，写入前自动备份至 `FTAI_HOST_HOME/memory-backups/`） | 合并重复、清理陈旧的同时保证用户可控与可回退 |
| 新对话联网默认值 | 默认开（与现状一致）；只影响之后在桌面端新建的对话和还没发出的草稿，已有对话不变；输入框里切换某个对话不改默认值 | 默认值存在桌面端的偏好里，`ftai run` 与远程控制建的对话不受它影响 |

## 位置与实现

- 宿主：核心插件 `personalization`（`apps/rust-host/plugins/personalization`），宿主协议 `ftaiPersonalization.get`、`set`、`instructions`、`setInstructions`。设置在 `FTAI_HOST_HOME/personalization.json`，个人指令是 `FTAI_HOST_HOME/AGENTS.md`。
- 风格段：系统提示词里名为 `ftai:response-style` 的一段，排在身份与回复语言规则之后，每一步按当时的设置取值；子 Agent 按日志里的 `subagent/descriptor` 认出来，不带这一段。英文一份，回复语言仍由宿主固定的规则决定。文本见插件的 `style.rs`，模型可见文本守卫（`crates/host/tests/model_visible.rs`）检查每种写法。
- 记忆管理：核心插件 `memory` 提供 `ftaiMemory.{isEnabled, setEnabled, isAutoConsolidateEnabled, setAutoConsolidateEnabled, accountInfo, list, read, delete, clear, previewConsolidation, applyConsolidation, cancelConsolidation}`，支持账号级全局记忆（`$FTAI_HOME/account-memories/<slot>/`）与项目记忆（`$FTAI_HOME/memories/<slug>/`），删除与整理均与模型的 `memory_write` 走同一把锁，完成后刷新运行环境索引。
- 界面：`components/react/settings/PersonalizationSettings.tsx`，状态在 `stores/react/personalization.ts`；新对话的联网默认值在 `stores/react/workspace.ts`（偏好键 `session:web-search-default`）。
