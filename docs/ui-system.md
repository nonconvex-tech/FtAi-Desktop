# FtAi Desktop UI 视觉体系与开发指南

本指南是 **FtAi-开源金融终端** 前端界面（`packages/client/app/src/client/` 与一方插件 `packages/plugins/*/src/client/`）的仓内唯一真源，沉淀自 `01`（设置页）→ `02 / 02b`（能力中心、功能页与内页）→ `03 / 03b / 03c`（单侧栏主壳层、对话流与右侧工作区）→ `04`（金融自选与行情卡）全链路竖切定稿。

新增或修改任何前端组件、样式与插件界面前，先确认所属**视觉域**并直接复用对应**组合原语**，避免跨域串用样式或重新发明局部零件。完整高保真样板对照见活视觉工作台 `apps/design-system`（`pnpm --dir apps/design-system board`）。

---

## 一、核心底线（全站通用）

1. **纯中性零色偏**：主壳层、主画布、卡片、表格选中态与分隔线均使用纯中性灰阶（不含偏蓝/偏紫/偏暖色偏）；仅在品牌强调（`--primary` / 深色提亮 `--settings-active-accent-fg`）、系统语义状态（成功/警告/危险）与领域语义（A 股红涨绿跌、Diff 增删）引入色彩。
2. **明确明暗表面阶梯**：
   - **浅色**：外壳/侧栏 `#f9f9f9` → 独立四角圆角（`12px`）主画布 `#ffffff` → 卡片 `#ffffff`（`9.5%` 外框、`6%` 内发丝线）→ 凹槽/代码块 `#fafafa` 或 `4%` 轻遮罩。
   - **深色**：外壳/侧栏 `#0a0a0a` → 独立主画布 `#121212` → 卡片/输入框/浮层 `#1f1f1f`（`10%` 白描边、`6%` 内发丝线）→ 分段选中 `#2d2d2d`。**外壳永远比画布暗，浮起卡片/输入框永远比 `#121212` 画布亮一阶**，禁止卡片直接落 `bg-background` 融底。
3. **统一全胶囊交互语言**：按钮（`Button`）、分段切换、筛选胶囊、拆分按钮、工具栏搜索/地址栏、同步状态触发器一律全胶囊（`9999px`）；卡片、浮层与凹槽使用柔和圆角（`10px / 12px / 14px / 16px`），告别 `0px` 生硬方角与 `2px` 粗重分隔线。
4. **做减法、不盒中套盒**：禁止白卡内套灰底提示盒、禁止满屏堆叠无必要彩色徽标、禁止给 hover 变色加 `transition-colors`（自选涨跌幅列悬停热力除外）。

---

## 二、三大视觉域决策表（严禁串域）

动笔前先定位你的界面属于哪个域——**80% 的视觉漂移源于把 B 域的有框卡片硬搬进 A 域，或把 C 域的压缩排版搬进 B 域**：

| 维度 | 域 A · 壳层与导航域 | 域 B · 配置与内容域 | 域 C · 密集工作区与终端域 |
|---|---|---|---|
| **典型页面** | 单侧栏、全宽顶栏、标签栏、侧栏内嵌子列表、文件树、审阅变更树 | 设置页、能力中心（插件/能力包/技能/MCP）、功能页（`FeaturePage`）、对话底部产出卡、弹窗 | 自选主分栏、个股详情与五档盘口、市场行业热力、盯盘小窗、文档预览台、代码 Review、内置浏览器 |
| **背景底色** | 浅 `#f9f9f9` / 深 `#0a0a0a`（毛玻璃底） | 浅 `#ffffff` / 深 `#181818`（设置与功能页）或 `#121212`（对话内） | 浅 `#ffffff` / 深 `#121212`（文档阅读台托底浅 `oklch(0.967 0 0)` / 深 `oklch(0.155 0 0)`） |
| **容器形态** | **无框透明布局**；行态用纯黑/纯白 alpha scrim（`--sidebar-row-fill` / `-strong`） | **纯白/深石墨卡片**（`16px` `.settings-card` 或 `14px` `.chat-output-card`），外框 `9.5%`/`10%`，内发丝线 `6%` | **无外框发丝分栏**：`1px` 轻发丝线（`5.5%`–`7%`）、不透明纯中性选中/悬停行（兼容 `sticky` 列） |
| **字号基准** | 侧栏行 `text-nav`（14px）；顶栏标签 `text-xs`（12px） | 页标题 `22px`（`-0.02em`）、分组 `13px`、行标题 `13.5px`、说明 `12px`、控件 `12.5px` | 列表/行情主数据 `text-sm` 或 `text-xs` + `tabular-nums`；盘口/元信息 `text-2xs`（11px） |
| **典型禁区** | 严禁给侧栏行套白底卡片框；严禁在毛玻璃上用带色半透明底 | 严禁白卡内嵌灰盒子；严禁在设置页手写页头/卡片/逐行横线 | 严禁拉大行距套大卡片破坏看盘密度；严禁使用 `2px` 粗列竖线或冷蓝选中行 |

---

## 三、高频组合原语与控件选型

**原则：优先使用已有组合原语与公共 CSS 类，能复用绝不手写等价 Tailwind 拼接。**

| 需求场景 | 必须使用 | 禁止写法 |
|---|---|---|
| 通用全胶囊分段切换（筛选/周期/Tab） | `SegmentedControl`（应用 `components/react/ui/SegmentedControl` 与 `@ftai/plugin-sdk/app` 均有导出；`size="xs" \| "sm" \| "md"`、`role="group" \| "tablist"`、`equalWidth`） | 手写 `rounded-md bg-muted/60 p-0.5` 方角分段或重复拼接轨道/滑块样式 |
| 设置页整页 / 分组 / 设置行 / 分段 | `SettingsPage` + `SettingsGroup` + `SettingsRow` + `SettingsSegmented` | 手写 `h2.text-2xl`、`max-w-4xl`、`rounded-surface border bg-card`、`border-t border-border/60` |
| 插件功能页（说明、统计、步骤、亮点） | `@ftai/plugin-sdk/app` 的 `FeaturePage`、`FeatureIntro`、`FeatureStats`、`FeatureTiles`、`FeatureSteps`、`FeatureStatus` | 自造页面头部、白卡内套灰框、把主按钮孤立换行落左下角 |
| 域 B 表面卡片与对话底部产出卡 | `SurfaceCard`（`variant="section"` 16px 分组卡 + 6% 自动发丝线 / `variant="output"` 14px 对话产出卡；应用与 `@ftai/plugin-sdk/app` 均有导出） | 旧版 `surface-card rounded-surface bg-card` 或 `bg-background`（深色融底）、手写零散卡片边框 |
| 能力中心主列表与二级详情页 | `.cap-grid`、`.cap-detail-head`、`CapabilityDetailHeader`、`.cap-meta-grid`、`.cap-stat-strip`、`.cap-doc-card`、`.cap-update-btn` + `SegmentedControl` + `SearchInput` | 裸露键值对、半透明灰底 README 卡、方角状态标签堆叠 |
| 搜索框 / 工具栏检索框 | `SearchInput`（应用与 `@ftai/plugin-sdk/app` 均有导出：`variant="pill"` 域 C 全胶囊软凹槽 / `variant="surface"` 域 B 柔和圆角实体面，内置图标与清空按钮、转发 ref） | 手写 `relative` + 绝对定位 `IconSearch` + 方角线框 `rounded-md` 输入框 |
| 一体化拆分按钮（文件打开 / 加自选 / 审批） | `SplitButton`（应用与 `@ftai/plugin-sdk/app` 均有导出）包裹两个 `Button`（支持 Tooltip/Dropdown 包装触发器，自动去内圆角与 `-1px` 折叠共享缝） | 手写 `rounded-r-none` / `-ml-px rounded-l-none` 或方角拼接、两半高度不一致 |
| 通用按钮与图标 | `Button` 五档尺寸 + `@tabler/icons-react`（实心用 `*Filled`，不伪造 `fill`） | 手写 `<button>` 替代普通按钮、引入 `lucide-react` / `reka-ui` |
| 聚焦环、字号与语义色 | `soft-ring focus-visible:soft-ring-active`、标准 Tailwind 档位与语义 token | `text-[Npx]`、`red-500`/`emerald-700` 等调色板色阶、`focus-visible:ring-2`、`ring-offset-*` |

---

## 四、Golden Examples（抄作业索引）

新增同类型界面时，先打开对应样板源码对齐密度、token 与结构：

| 要做的界面 | 参考真实源码（直接抄作业） | 对应活展板切片 |
|---|---|---|
| 设置页与设置二级页 | `packages/client/app/src/client/components/react/settings/SettingsPage.tsx`、`GeneralSettings.tsx` | `01 · 设置页` |
| 能力中心列表与详情页 | `packages/client/app/src/client/components/react/capabilities/CapabilityDetailHeader.tsx`、`PluginDetailPage.tsx` | `02 / 02b` |
| 一方插件功能页 | `packages/plugins/remote-control/src/client/react/`、`packages/client/app/src/client/components/react/features/FeaturePrimitives.tsx` | `02 / 02b` |
| 单侧栏与全宽顶栏壳层 | `packages/client/app/src/client/components/react/AppShell.tsx`、`sidebar/Sidebar.tsx` | `03 · 侧栏与主对话` |
| 对话流卡片、表格、审批/提问与摘要浮卡 | `packages/client/app/src/client/components/react/chat/Outputs.tsx`、`StockCard.tsx`、`AgentInteractionCard.tsx`、`styles/react-chat.css`、`styles/markdown.css` | `03b · 对话流内容区` |
| 右侧标签栏、PDF 阅读台、浏览器与 Review | `packages/client/app/src/client/components/react/panels/TabsBar.tsx`、`DocumentPreview.tsx`、`BrowserAddress.tsx`、`ReviewPanel.tsx`、`ReviewTree.tsx` | `03c · 右侧工作区` |
| 高密度金融表、五档盘口与行业热力 | `packages/plugins/watchlist/src/client/watchlist.css`、`react/View.tsx`、`react/Quote.tsx`、`react/Market.tsx` | `04 · 金融自选视图` |

---

## 五、高发踩坑与跨平台硬约束

1. **弹层触发器严禁几何缩放**：带 `aria-haspopup` 的触发器（菜单/下拉/Popover）按下禁止 `scale` / `translate`，否则 Radix / Floating UI 追踪实时边界矩形会让弹出层逐帧抖动；只做底色反馈。
2. **侧栏底栏（`railFooter`）提示一律向上弹出**：底部图标按钮（设备、更新、设置）统一使用 `<TooltipContent side="top">`，禁止 `side="right"` 遮挡右侧按钮或主画布。
3. **标签栏选中态区分平台挂载位置**：浮起纯白/深石墨选中标签（`--tab-strip-window-selected`）只作用于 `.page-toolbar[data-size="window"]`（macOS `#f9f9f9`/`#0a0a0a` 外壳顶栏）；Windows/Linux 页面内工具栏（`data-size="page"`）与底部面板坐在 `var(--background)` 上，必须保留 `--tab-strip-selected` 透明轻遮罩，避免白底叠白块。
4. **文档预览页码浮层不常驻**：多页 PDF/Office 保持连续纵向滚动，页码仅在滚动时短暂浮出纯数字 `当前 / 总页数`（`pointer-events: none`），停滚 `1000ms` 后平滑淡出。
5. **自定义单词型字号必须同步 `tailwind-merge`**：在 `@theme inline` 中新增单词型 `--text-*`（如 `--text-nav`、`--text-chat`）时，必须同步登记到 `packages/client/app/src/client/lib/utils.ts` 的 `extendTailwindMerge`，否则 `cn()` 会将其误判为文字颜色并静默吞掉。
6. **高密度表格固定列防穿透**：含 `position: sticky` 固定列的表格，表头、选中行与悬停行必须使用**不透明**纯中性色（不可用半透明 `rgb(... / 6%)`），否则横向滚动时正文文字会从固定列背后透出。
7. **Token 与样式自动守卫**：所有全局 token 定义在 `packages/client/app/src/client/styles/index.css`，基础红线由 `tests/ui-style-guard.test.ts` 在 `pnpm test` 阶段自动拦截；颜色 token 必须同时提供浅色与 `.dark` 分支，不在组件里散落 `dark:` 类。
