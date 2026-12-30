# FtAi Desktop UI 视觉体系与开发指南

本指南是 **FtAi-开源金融终端** 前端界面（`packages/client/app/src/client/` 与一方插件 `packages/plugins/*/src/client/`）的仓内唯一真源，沉淀自 `01`（设置页）→ `02 / 02b`（能力中心、功能页与内页）→ `03 / 03b / 03c`（单侧栏主壳层、对话流与右侧工作区）→ `04`（金融自选与行情卡）全链路竖切定稿。

新增界面或改变视觉表现前，先确认所属**视觉域**并直接复用对应**组合原语**，避免跨域串用样式或重新发明局部零件。完整高保真样板对照见活视觉工作台 `apps/design-system`（`pnpm --dir apps/design-system board`）。

---

## 零、基础令牌、组件与写法规则

这一节优先于下文各节；下文与它冲突时以这里为准。目标是让每个元素的外观只有一个来源，改一处就全应用一致，读代码就能知道最终长什么样。

### 令牌

| 类别 | 只用这些 | 不要写 |
|---|---|---|
| 字号 | `text-xs` 12/16 说明、元信息、徽标；`text-sm` 13/18 控件、菜单、列表、表单、按钮；`text-base` 14/20 侧栏、正文段落、卡片标题；`text-lg` 16/24 小标题。对话正文用 `text-chat`（随用户字号设置）。CSS 里用 `var(--text-xs)` 等 | 10px、11px、12.5px、13.5px 这类中间值；`text-[13px]`；CSS 里直接写 px/rem 字号 |
| 文字颜色 | `text-foreground` 主、`text-muted-foreground` 次、`text-tertiary` 三级（`text-secondary`、`text-tertiary` 只生成文字颜色） | `text-muted-foreground/60` 等透明度修饰；用 `opacity-*` 调灰（禁用态 `disabled:opacity-50` 除外） |
| 语义色 | `destructive` 只给错误与危险操作；`warning` 给需要留意但不是错误的状态（如完全访问权限、配置待更换）；`success`、`info` 少用。颜色只给需要用户处理的那一项 | 把高饱和红用在可以稍后处理的提醒上；同一屏多种彩色信号并存 |
| 描边 | 外框 `border`（即 `--border`）；卡片、表格、代码块里的分隔线 `border-border-subtle`；输入框、按键等控件 `border-input`，悬停加深用 `--input-hover` | 给某个组件另起描边色 |
| 填充 | `bg-fill` 静止的浅底（气泡、图标底座、输入凹槽）与悬停；`bg-fill-strong` 选中、按下、进度条轨道 | 给某个组件另起浅底色 |
| 圆角 | `rounded-sm` / `md` / `lg` / `xl` / `full` | `rounded-[Npx]` 等任意值 |
| 间距与尺寸 | Tailwind 4px 栅格 | `px-[5px]`、`py-0.2`、`h-4.5` 这类魔法数字 |
| 聚焦环 | `focus-ring`（键盘聚焦时显示）；要在别的状态点亮时才拆成 `soft-ring` 加 `…:soft-ring-active` | 与 `outline-none` 同写（它排在后面，会把聚焦环关掉）；`focus-visible:ring-*` |
| 光标 | 全局一律箭头，输入控件为文本光标；拖拽、调整宽度等专用光标用 `cursor-col-resize` 等工具类 | `cursor-pointer`、`cursor-not-allowed`；`cursor: … !important` |
| 阴影 | 弹层用 `shadow-popover` | 手写多层 box-shadow |

### 变量与样式放在哪

样式在 `packages/client/app/src/client/styles/`。`index.css` 只放全局变量、`@theme` 映射、基础样式和几个模块共用的类（`ui-*`、`surface-card`、`popover-card` 等）；只属于一块界面的样式放对应的专题文件：

| 文件 | 内容 |
|---|---|
| `markdown.css` | Markdown 正文、链接与提及、代码着色、代码选区 |
| `react-chat.css` | 对话、产出卡、活动记录与缩略图、图片灯箱 |
| `react-composer.css` | 输入框、候选列表、推理强度滑杆 |
| `react-panels.css` | 右侧面板、标签条、文档预览、审阅差异底色 |
| `react-browser.css`、`react-agent-view.css`、`react-intro.css`、`react-mcp-apps.css` | 内置浏览器、画中画、新对话页、MCP App |

1. **先用已有的通用变量。** 底色、描边、分隔线、填充、圆角、投影都先从[令牌](#令牌)表和 `index.css` 里找，不为某个组件另起一个同值或近似的变量。
2. **`:root` 只放多处共用的取值。** 只有一个文件在用的取值直接写进使用它的规则；深浅不同时，在旁边写一条 `.dark .foo { … }`，组件里仍不写 `dark:`。
3. **不写只转手的变量。** `--a: var(--b)` 这种变量没有自己的取值，使用处直接用 `--b`。
4. **颜色变量明暗成对。** `:root` 里写了色值，`.dark` 里就要另给一份；引用其他变量算出来的随主题自动变化，不用重写；只有要在局部 `dark` 作用域（如图片灯箱）里取深色值时才重写，因为 `var()` 在声明处就求值了。
5. **不用就删。** 变量、`@theme` 映射和样式类没有使用者时一并删掉。公开给插件的变量（`@ftai/plugin-sdk/tokens`）是契约，改名或删除按插件契约处理。

### 基础组件

应用内从 `@/components/react/ui/*` 引用，插件从 `@ftai/plugin-sdk/app` 引用。

| 组件 | 用法 |
|---|---|
| `Button` | 高度 `xs` 24、`sm` 28、`md` 32（默认）、`lg` 36；`xl` 44 只给整窗引导、登录、授权页上的全宽主操作；`icon-xs` / `icon-sm` / `icon` / `icon-lg` 为同高正圆。按钮里图标的尺寸由档位决定。只有图标的 `ghost` 按钮默认次级色，悬停、展开、按下时回到正文色，调用处不写文字颜色 |
| `Input`、`Select`、`Textarea` | 共用一份字段外观；`Input`、`Select` 高 `md` 32（默认）、`sm` 28，与按钮同档，同一行的字段与按钮选同一档。出错态用 `aria-invalid` |
| `DialogContent` | 宽度 `size`：`sm` 384（单个确认）、`md` 448（默认，普通表单）、`lg` 576（列表与较长内容）。不写 `max-w-*` |
| `Switch` | `md` 20×36（默认，设置行）、`sm` 16×28（菜单与工具条里的行内开关） |
| `RadioGroup` | 单选组（Radix）：整行可点，左侧圆点，方向键切换 |
| `Tabs` | 标签切换面板（Radix），自动关联 id 与 aria-controls。只切换筛选、没有面板的用 `SegmentedControl` |
| `EmptyState` | 列表、页面、搜索没有内容，或整块内容打不开时：图标、一句话标题、可选说明与操作。整块面板用 `fill` 撑满并居中；出错用 `tone="destructive"`，还没开始用的功能的首屏介绍用 `tone="intro"` |
| `Placeholder` | 一行灰字的列表空态与失败态，默认带虚线框；侧边树、菜单、浮层里用 `plain`，不带框 |
| `LoadingRow` | 读取中：转圈加一行灰字；整块面板用 `fill` 撑满并居中 |
| `Toolbar` + `ToolbarContent` + `ToolbarActions` | 顶栏与面板工具条，`size` 为 `window` / `page`（主页面顶栏，由外壳按平台决定）、`panel`（右侧面板，38px）、`address`（内置浏览器，32px）；主页面顶栏左侧的标题、路径或标签放进 `ToolbarPath` |
| `Field` | 表单字段：标签、控件、说明，标签自动关联控件 |
| `Facts` + `Fact` | 卡片里并排的几格基本信息，标签在上、值在下；口径要说明时用 `hint` 跟在标签后 |
| `DetailList` + `DetailItem` | 弹窗里的键值详情，宽窗两列；长标识与说明用 `wide` 占一行，要复制的传 `copy`。没有值的项自动不显示 |
| `DateRangePicker` | 时间范围：快捷档加自定义起止，`precision` 为 `day` / `second`，按北京时间计算，最长 366 天 |
| `Progress` | 进度条，`value` 取 0–1，不给表示进行中但总量未知；用量类指标传 `role="meter"` |
| `Checkbox` | 唯一的复选框，支持 `'indeterminate'` |
| `Badge` | 所有小标签、状态胶囊、计数；`tone` 为 neutral / info / success / warning / danger |
| `StatusDot` | 所有 6px 状态圆点（未读、在线、待处理、出错） |
| `Spinner` | 所有加载转圈，`sm` 14px、`md` 16px，颜色跟随文字 |
| `Notice` | 表单、卡片、面板里的行内结果与错误提示，`tone` 为 info / success / warning / danger |
| `DropdownMenu*` / `ContextMenu*` | 宽度默认 176–320px，长说明在其中换行；危险项用 `variant="destructive"`，需要留意的项用 `variant="warning"`；单选、勾选一律用 RadioItem / CheckboxItem，选中标记是右侧对勾；分组标题用 `DropdownMenuLabel`；菜单项里的图标不写尺寸、颜色、外边距 |
| `TooltipContent` | 默认 12px、最宽 240px |
| `SegmentedControl`、`SearchInput`、`SurfaceCard`、`Settings*`、`Feature*` | 见下文第三节 |

### 写法规则

1. **组件决定样式，调用处只声明语义。** 给组件传的 `className` 只写布局（外边距、宽高约束、flex/grid 位置、显示隐藏），不写颜色、字号、字重、高度、内边距、圆角、阴影。需要不同外观就用组件的 `variant` / `size`；没有合适的档位时先补组件，不在调用处覆盖。
2. **不从外面改组件内部。** 不用 `!important`、`!` 前缀、`[&_*]`、`[&>svg]` 去改组件里的元素；全局 CSS 不按上下文选择器（如 `.some-page button:not(...)`）改写组件。
3. **同一视觉角色只有一个实现。** 徽标用 `Badge`、状态点用 `StatusDot`、转圈用 `Spinner`、行内提示与错误条用 `Notice`、复选框用 `Checkbox`、单选用 `RadioGroup`、标签页用 `Tabs`、空状态用 `EmptyState`、进度条用 `Progress`、分段切换用 `SegmentedControl`、搜索框用 `SearchInput`；不手写等价物。
4. **按类型穷举声明，不写「默认加例外名单」。** 不同类型的显示差异用 `Record<Kind, …>`（配合 `satisfies`）逐一写明，漏写一种编译就不通过。
5. **状态只有一个来源。** 能由已有数据算出的值就计算，不保存副本再手动同步。
6. **布局交给 CSS。** 用 flex、grid、sticky 完成布局，不用 JS 测量、像素微调、`scale` / `translate` 对齐、占位元素或互相耦合的魔法数字。
7. **组件定义在模块顶层**，不在渲染函数里定义组件；条件超过两层就拆成函数或查表。
8. **自然语言用正文字体。** 等宽字体只用于代码、命令、路径、标识符。
9. **先收敛，再扩展。** 某一处想要与众不同的外观时，先退回已有的变体和档位；只有在多处重复出现、成熟设计系统里也有对应物时，才给基础组件加变体。有色底（深色遮罩、主色卡片）上的控件用 `dark` 作用域翻转令牌，不为它单开变体。

---

## 一、核心底线（全站通用）

1. **纯中性零色偏**：主壳层、主画布、卡片、表格选中态与分隔线均使用纯中性灰阶（不含偏蓝/偏紫/偏暖色偏）；仅在品牌强调（`--primary` / 深色提亮 `--settings-active-accent-fg`）、系统语义状态（成功/警告/危险）与领域语义（A 股红涨绿跌、Diff 增删）引入色彩。
2. **明确明暗表面阶梯**：
   - **浅色**：外壳/侧栏 `#f9f9f9` → 主画布 `#ffffff`（铺满侧栏以右的窗口，标题栏右段并入画布，不留边距、无圆角无投影，与侧栏之间只有一条 `--border-subtle` 细线）→ 卡片 `#ffffff`（`8%` 外框、`4.8%` 内分隔线）→ 凹槽/代码块 `#fafafa` 或 `4%` 轻遮罩。
   - **深色**：外壳/侧栏 `#0a0a0a` → 主画布 `#121212`（同样铺满）→ 卡片/输入框/浮层 `#1f1f1f`（`8%` 白描边、`6%` 内分隔线）→ 分段选中 `#2d2d2d`。**外壳永远比画布暗，浮起卡片/输入框永远比 `#121212` 画布亮一阶**，禁止卡片直接落 `bg-background` 融底。
3. **统一全胶囊交互语言**：按钮（`Button`）、分段切换、筛选胶囊、拆分按钮、工具栏搜索/地址栏、同步状态触发器一律全胶囊（`9999px`）；卡片、浮层与凹槽使用柔和圆角（`10px / 12px / 16px`），告别 `0px` 生硬方角与 `2px` 粗重分隔线。
4. **做减法、不盒中套盒**：禁止白卡内套灰底提示盒、禁止满屏堆叠无必要彩色徽标、禁止给 hover 变色加 `transition-colors`（自选涨跌幅列悬停热力除外）。

---

## 二、三大视觉域决策表（严禁串域）

动笔前先定位你的界面属于哪个域——**80% 的视觉漂移源于把 B 域的有框卡片硬搬进 A 域，或把 C 域的压缩排版搬进 B 域**：

| 维度 | 域 A · 壳层与导航域 | 域 B · 配置与内容域 | 域 C · 密集工作区与终端域 |
|---|---|---|---|
| **典型页面** | 单侧栏、全宽顶栏、标签栏、侧栏内嵌子列表、文件树、审阅变更树 | 设置页、能力中心（插件/能力包/技能/MCP）、功能页（`FeaturePage`）、对话底部产出卡、弹窗 | 自选主分栏、个股详情与五档盘口、市场行业热力、盯盘小窗、文档预览台、代码 Review、内置浏览器 |
| **背景底色** | 浅 `#f9f9f9` / 深 `#0a0a0a`（毛玻璃底） | 浅 `#ffffff` / 深 `#181818`（设置与功能页）或 `#121212`（对话内） | 浅 `#ffffff` / 深 `#121212`（文档阅读台托底浅 `oklch(0.967 0 0)` / 深 `oklch(0.155 0 0)`） |
| **容器形态** | **无框透明布局**；行态用纯黑/纯白 alpha scrim（`--fill` / `--fill-strong`） | **纯白/深石墨卡片**（`SurfaceCard`：分组卡 `16px`、弹窗列表与对话产出卡 `12px`），外框 `--border`，内分隔线 `--border-subtle` | **无外框发丝分栏**：`1px` 轻发丝线（`5.5%`–`7%`）、不透明纯中性选中/悬停行（兼容 `sticky` 列） |
| **字号基准** | 侧栏行 `text-base`（14px）；顶栏标签 `text-sm`（13px） | 页标题 `22px`（`-0.02em`）、分组标题 `text-sm`、行标题 `text-sm` 中等字重、说明 `text-xs`、控件 `text-sm` | 列表/行情主数据 `text-sm` + `tabular-nums`；盘口/元信息 `text-xs` |
| **典型禁区** | 严禁给侧栏行套白底卡片框；严禁在毛玻璃上用带色半透明底 | 严禁白卡内嵌灰盒子；严禁在设置页手写页头/卡片/逐行横线 | 严禁拉大行距套大卡片破坏看盘密度；严禁使用 `2px` 粗列竖线或冷蓝选中行 |

---

## 三、高频组合原语与控件选型

**原则：优先使用已有组合原语，能复用绝不手写等价 Tailwind 拼接。**

| 需求场景 | 必须使用 | 禁止写法 |
|---|---|---|
| 通用全胶囊分段切换（筛选/周期/Tab） | `SegmentedControl`（应用 `components/react/ui/SegmentedControl` 与 `@ftai/plugin-sdk/app` 均有导出；`size="xs" \| "sm" \| "md"`、`role="group" \| "radiogroup" \| "tablist"`、`equalWidth`） | 手写 `rounded-md bg-muted/60 p-0.5` 方角分段或重复拼接轨道/滑块样式 |
| 窗口顶部的模式切换 | `layout/ModeSwitcher`，用 `SegmentedControl` 的 `iconOnly`：只画图标，每段 28px 宽，名称、快捷键与说明写在 `tip` 里，提醒用 `mark` 放 `StatusDot`。只有一个模式时不画 | 只有图标却没有提示的分段；为它另写一套轨道与滑块 |
| 设置页整页 / 分组 / 设置行 | `SettingsPage` + `SettingsGroup` + `SettingsRow`；行内单选用 `SegmentedControl` 的 `role="radiogroup"`，要用户处理的行传 `attention`，行首另有布局的行（如设备行）用 `RowFrame` | 手写 `h2.text-2xl`、`max-w-4xl`、`rounded-surface border bg-card`、`border-t border-border/60` |
| 插件功能页（说明、统计、步骤、亮点） | `@ftai/plugin-sdk/app` 的 `FeaturePage`、`FeatureIntro`、`FeatureStats`、`FeatureTiles`、`FeatureSteps`、`FeatureStatus`；一方插件自己接管关闭页时用 `@ftai/plugin-sdk-internal/app` 的 `FeatureOffCard` | 自造页面头部、白卡内套灰框、把主按钮孤立换行落左下角 |
| 域 B 表面卡片与对话底部产出卡 | `SurfaceCard`（`variant="section"` 16px 分组卡、`"inset"` 12px 弹窗列表，两者自动在直接子项之间画 `--border-subtle` 分隔线，不成行的内容先包一层；`"form"` 表单卡；`"output"` 12px 对话产出卡；应用与 `@ftai/plugin-sdk/app` 均有导出） | 旧版 `surface-card rounded-surface bg-card` 或 `bg-background`（深色融底）、手写零散卡片边框 |
| 设置里的流水记录（用量、账单） | `RecordList` + `RecordRow`：筛选、统计、列表、加载更多与各种空态由它统一；单条详情用 `RecordDialog`，内容用 `DetailList` 分组 | 手写 `<table>`、逐页自造筛选栏与加载更多 |
| 能力中心主列表与二级详情页 | `CardItem`（单列放进 `SurfaceCard`，双列放进 `CardGrid`）、`Placeholder`；详情页用 `DetailHeader`、`InfoGrid` + `Info`、`DocumentCard`；筛选与搜索用 `FilterPills`、`SearchInput` | 裸露键值对、半透明灰底 README 卡、方角状态标签堆叠 |
| 右侧面板的树与文件清单 | `panels/TreeRow`：行用 `TreeRow`（层级 `depth`、选中 `selected`、代码命中行 `dense`），行首用 `FolderMark` / `FileMark`，名字用 `FileName`；悬停浅一档、选中深一档，与侧栏一致 | 逐处手写行高、缩进与选中底色 |
| 搜索框 / 工具栏检索框 | `SearchInput`（应用与 `@ftai/plugin-sdk/app` 均有导出：`variant="pill"` 域 C 全胶囊软凹槽 / `variant="surface"` 域 B 柔和圆角实体面，内置图标与清空按钮、转发 ref） | 手写 `relative` + 绝对定位 `IconSearch` + 方角线框 `rounded-md` 输入框 |
| 一体化拆分按钮（文件打开 / 加自选 / 审批） | `SplitButton`（应用与 `@ftai/plugin-sdk/app` 均有导出）包裹两个 `Button`（支持 Tooltip/Dropdown 包装触发器，自动去内圆角与 `-1px` 折叠共享缝） | 手写 `rounded-r-none` / `-ml-px rounded-l-none` 或方角拼接、两半高度不一致 |
| 通用按钮与图标 | `Button` 四档尺寸 + `@tabler/icons-react`（实心用 `*Filled`，不伪造 `fill`）；说明用的图标直接放：引导与介绍用主色（卡头 20px，居中的首屏用 `EmptyState` 的 `tone="intro"`），弹窗页头传给 `DialogHeader` 的 `icon`，颜色跟随状态，空状态用 `EmptyState` 自带的灰色 | 给图标垫灰底或彩色底块（服务商等品牌标识的统一底座、头像与附件缩略图的占位除外）、手写 `<button>` 替代普通按钮、引入 `lucide-react` / `reka-ui` |
| 聚焦环、字号与语义色 | `soft-ring focus-visible:soft-ring-active`、标准 Tailwind 档位与语义 token | `text-[Npx]`、`red-500`/`emerald-700` 等调色板色阶、`focus-visible:ring-2`、`ring-offset-*` |

---

## 四、Golden Examples（抄作业索引）

新增同类型界面时，先打开对应样板源码对齐密度、token 与结构：

| 要做的界面 | 参考真实源码（直接抄作业） | 对应活展板切片 |
|---|---|---|
| 设置页与设置二级页 | `packages/client/app/src/client/components/react/settings/SettingsPage.tsx`、`GeneralSettings.tsx` | `01 · 设置页` |
| 能力中心列表与详情页 | `packages/client/app/src/client/components/react/capabilities/DetailParts.tsx`、`common.tsx` | `02 / 02b` |
| 一方插件功能页 | `packages/plugins/remote-control/src/client/react/`、`packages/client/app/src/client/components/react/ui/FeaturePage.tsx` | `02 / 02b` |
| 单侧栏与全宽顶栏壳层 | `packages/client/app/src/client/components/react/AppShell.tsx`、`sidebar/Sidebar.tsx` | `03 · 侧栏与主对话` |
| 对话流卡片、表格、审批/提问与摘要浮卡 | `packages/client/app/src/client/components/react/chat/Outputs.tsx`、`StockCard.tsx`、`AgentInteractionCard.tsx`、`styles/react-chat.css`、`styles/markdown.css` | `03b · 对话流内容区` |
| 右侧标签栏、PDF 阅读台、浏览器与 Review | `packages/client/app/src/client/components/react/panels/TabsBar.tsx`、`TabFrame.tsx`、`DocumentPreview.tsx`、`BrowserAddress.tsx`、`ReviewPanel.tsx`、`ReviewTree.tsx` | `03c · 右侧工作区` |
| 高密度金融表、五档盘口与行业热力 | `packages/plugins/watchlist/src/client/watchlist.css`、`react/View.tsx`、`react/Quote.tsx`、`react/Market.tsx` | `04 · 金融自选视图` |

---

## 五、高发踩坑与跨平台硬约束

1. **弹层触发器严禁几何缩放**：带 `aria-haspopup` 的触发器（菜单/下拉/Popover）按下禁止 `scale` / `translate`，否则 Radix / Floating UI 追踪实时边界矩形会让弹出层逐帧抖动；只做底色反馈。
2. **侧栏底栏（`railFooter`）提示一律向上弹出**：底部图标按钮（设备、更新、设置）统一使用 `<TooltipContent side="top">`，禁止 `side="right"` 遮挡右侧按钮或主画布。
3. **标签栏布局与选中态全平台一致**：工作区分栏时，主视图在左，标签面板固定在右，支持调整宽度和切换到完整视图。左右两栏开合时，内容都按展开后的宽度排好版整块滑动，不逐帧重排；右栏的收放按钮固定在最右，不随动画移动。标签只能在同一标签栏内拖动排序。顶栏与画布同为主画布底色，窗口栏、页面内工具栏与右侧面板的选中和悬停都用 `--fill-strong` 透明轻遮罩，不做浮起白卡、描边或投影；未选中标签用三级灰字，悬停不变字色（对齐 Codex）。
4. **文档预览页码浮层不常驻**：多页 PDF/Office 保持连续纵向滚动，页码仅在滚动时短暂浮出纯数字 `当前 / 总页数`（`pointer-events: none`），停滚 `1000ms` 后平滑淡出。
5. **自定义单词型字号必须同步 `tailwind-merge`**：在 `@theme inline` 中新增单词型 `--text-*`（如 `--text-chat`）时，必须同步登记到 `packages/client/app/src/client/lib/utils.ts` 的 `extendTailwindMerge`，否则 `cn()` 会将其误判为文字颜色并静默吞掉。
6. **高密度表格固定列防穿透**：含 `position: sticky` 固定列的表格，表头、选中行与悬停行必须使用**不透明**纯中性色（不可用半透明 `rgb(... / 6%)`），否则横向滚动时正文文字会从固定列背后透出。
7. **Token 与样式自动守卫**：基础红线与[变量的放置规则](#变量与样式放在哪)由 `tests/ui-style-guard.test.ts` 在 `pnpm test` 阶段自动拦截。单处使用却要留在 `:root` 的变量、两个主题同色的变量，在该文件里登记并写明理由。
