# UI 风格规范

本文档约定前端（`packages/client/app/src/client/components/react/` 与一方插件 `packages/plugins/*/src/client/`）的全局字号、颜色、圆角、阴影、聚焦环与通用控件规则。所有 token 定义在 [index.css](../../packages/client/app/src/client/styles/index.css)。

新写或改动 UI 前先读本文与对应领域的子规范；规范未覆盖的场景，先补充文档再动手，避免视觉与交互漂移。

## 代码入口与子规范索引

| 领域 | 当前代码入口 | 子规范 |
|---|---|---|
| 主窗口、顶栏、分栏与侧栏 | `components/react/AppShell.tsx`、`layout/WindowTitlebar.tsx`、`panels/PanelWorkspace.tsx`、`sidebar/` | [ui/app-shell.md](ui/app-shell.md) |
| 设置页与功能页 | `components/react/settings/`、`settings-pages.tsx` | [ui/settings.md](ui/settings.md) |
| 对话流、输入框、交互卡与审阅 Diff | `components/react/chat/`、`composables/react/useComposerSuggestions.ts` | [ui/chat.md](ui/chat.md) |
| 内置浏览器、地址栏、新标签页与画中画 | `stores/react/browser.ts`、`components/react/panels/`、`chat/AgentView.tsx` | [ui/browser.md](ui/browser.md) |
| 登录引导、授权屏、横幅与专用弹窗 | `components/react/auth/`、`feature-tips/`、`automations/` | [ui/auth-and-misc.md](ui/auth-and-misc.md) |
| 自选行情页、图表与盯盘小窗 | `packages/plugins/watchlist/src/client/` | [ui/watchlist.md](ui/watchlist.md) |

---

## 一、字号体系

全部走 Tailwind 档位与自定义 token，**禁止**新增 `text-[Npx]` 任意值和 `<style>` 内手写 `font-size`（除非是无法用 class 表达的伪元素/深层选择器，且值必须等于某个标准档）。

| 档位 | 值 | 用途 |
|---|---|---|
| `text-2xl` | 24px | 页面主标题（能力中心、详情页、设置页），配 `font-semibold tracking-tight` |
| `text-sm` / `text-chat` | 14px（`--chat-font-size`） | **正文基准**：主内容区列表项主文本、按钮文本、表单 label、消息气泡、Markdown 正文、耗时头部（用时 xxs） |
| `text-nav` | 14px / 20px | **侧栏/导航专用**：侧栏会话、项目行、分组头、设置侧栏（对齐 Codex 侧栏）。与 `text-sm` 同值不同义，勿在主内容区使用 |
| `text-composer` | 13px / 18px | **输入框控件专用**：composer 工具条按钮文字与新对话页项目栏。与 `text-nav` 语义不同，两者不互相借用 |
| `text-chat-code` | 12px（`--chat-code-font-size`） | **代码块基准**：Markdown 代码块内部文本，行高取 `max(1.5em, 20px)` |
| `text-xs` | 12px | 次级信息：列表项描述、表单 hint、空状态描述、紧凑面板（changes / Review diff）主文本 |
| `text-2xs` | 11px | 元信息：路径、时间戳、状态码、紧凑面板操作按钮 |
| `text-3xs` | 10px | 最小档：徽标计数、增删行数。**低于此请勿再缩** |

### 自定义字号与 `cn()`

`text-nav` / `text-composer` / `text-chat` / `text-chat-code` / `text-2xs` / `text-3xs` 是 `@theme inline` 里注册的自定义字号。`tailwind-merge` 读不到主题配置，只能靠内置的 t-shirt size 校验器猜：`2xs`、`3xs` 形似标准档能被猜中，但 **`text-nav` / `text-composer` / `text-chat` / `text-chat-code` 是单词，默认会被归进「文字颜色」组**——于是 `cn("text-chat", "text-muted-foreground")` 会把 `text-chat` 当成冲突项删掉，元素静默回落到继承字号。这类 bug 类型检查和构建都发现不了，只在视觉上暴露。

已在 `packages/client/app/src/client/lib/utils.ts` 用 `extendTailwindMerge` 把 `nav`、`composer`、`chat`、`chat-code` 登记进 `font-size` 组。**新增自定义字号 token 时，必须同步加进那份清单**。

### 语义角色对照与混排对齐

- **区块子标题**：`text-sm font-semibold`（紧凑面板可降 `text-xs font-medium`）
- **列表项主文本**：主内容区 `text-sm font-medium` / 侧栏 `text-nav` / 紧凑面板 `text-xs`，三套密度域内部各自保持一致
- **空状态**：标题 `text-sm font-medium` + 描述 `text-xs`；紧凑面板整体低一档（标题 `text-xs` + 描述 `text-2xs`）
- **表单**：label `text-sm font-medium`，hint `text-xs text-muted-foreground/70`
- **混排对齐**：不同字号出现在同一行时，flex 容器必须加 `items-baseline` 按文字基线对齐，否则小字号会浮在偏上位置。

---

## 二、颜色

只用语义 token，**禁止**在组件里写调色板刻度类（`red-500`、`emerald-700` 等）和 hex/rgb 字面量。

| token | 用途 |
|---|---|
| `foreground` / `muted-foreground` | 主文本（浅色 `#1a1c1f`，深色 `#dfdfdf`） / 次级文本（60~70% 柔和度） |
| `text-secondary` / `text-tertiary` | 次级/三级文本（70% / 50% 纯净透明度阶梯） |
| `icon-primary` / `icon-secondary` / `icon-tertiary` | 主/次/三级图标层级 |
| `primary` | 强调、主操作（Apple systemBlue） |
| `destructive` | 错误、删除、diff 减行 |
| `success` | 成功、运行中、diff 增行 |
| `warning` | 警告、未登录、启动中 |
| `info` | 信息、修改态文件 |
| `status-online` / `status-pending` / `status-error` / `status-idle` | 状态指示灯（在线、连接中/等待、出错、未开启/离线） |
| `accent` / `sidebar-accent` | hover 底色（侧栏配色域内用 `sidebar-accent`） |
| `sidebar-row-fill` / `sidebar-row-fill-strong` | 侧栏与顶栏工具按钮的 hover 与 active 交互 scrim |

- 状态色浅底用 `/10` 透明度（如 `bg-success/10 text-success`），明暗主题由 token 自动切换，不写 `dark:` 对。
- **状态指示灯与文本语义色分离**：`success` / `warning` 承担浅底文字与药丸标签的可读性；小尺寸指示灯圆点与图标角标（`6~10px`）消费 `status-online` / `status-pending` / `status-error` / `status-idle`，明暗主题各自标定为更明快通透的色值。叠放在图标右下角的角标统一为圆形家族，并带 `ring-[1.5px] ring-sidebar`（及底色遮罩 `bg-sidebar`）与底层图标线条分离。
- **已安排页工作建议图标**：用于区分建议类型的身份色，不表示运行状态——每日简报 `--automation-suggestion-daily`（蓝）、每周回顾 `--automation-suggestion-weekly`（紫）、阻塞项巡检 `--automation-suggestion-blocker`（绿）。三者消费功能级 token 并分别提供明暗主题值，图标 `size-4`、不加底座。
- **Review diff 增删底色例外**：整块等宽代码下 `bg-success/10` 在浅色白底会发灰发暗；专用 `--review-diff-*` token 带明亮色相 + 低 alpha（行底 ~14%、词级 ~32%），由 `.review-diff-line-*` / `.review-diff-word-*` 消费，明暗主题各自标定。**不要为了让 diff 更艳去改全局 `--success` / `--destructive`**。选中态与增删底二选一。

### 毛玻璃之上的交互底色

主窗口开着 macOS vibrancy，侧栏底色是铺在毛玻璃上的半透明 tint。**坐在半透明底上的行态填充必须用「纯黑/纯白 + alpha」的 scrim，不能用带色 token 加透明度**（如 `bg-sidebar-accent/70` 会随壁纸明暗翻转）。

侧栏两档填充已定义好，直接使用：`--sidebar-row-fill`（hover）与 `--sidebar-row-fill-strong`（选中、按下、行内次级按钮 hover），对应 `bg-sidebar-row-fill` / `bg-sidebar-row-fill-strong`。落在不透明面（卡片、`popover`、对话框）上的 `bg-accent/xx` 不受此限。

### hover 变色不做过渡

hover / 键盘高亮（`data-[highlighted]`）引起的背景色、文字色、边框色变化**直接切换，不加 `transition-colors`，也不在 CSS 里写 `background-color / color … ms`**。hover 才显现的行内按钮（`opacity-0 group-hover:opacity-100`）与折叠箭头的旋转同样不加过渡。

仍然保留过渡的是**与指针经过无关的运动**（外加一个明示例外：自选列表涨跌幅列的整列悬停热力，见 [ui/watchlist.md](ui/watchlist.md)）：布局与尺寸变化、开关滑块与轨道色、数值驱动的进度色、按压缩放（`active:scale-95`）、滚动条 thumb 淡入淡出，以及工作区分隔线高亮。

### 暗色表面色阶

暗色下的中性色阶按亮度排成一条链（对齐 Codex App 深色石墨黑系统），**新增表面必须先在这条链上定位，不能随手取 `--card`**：

| 用途 | oklch L |
|---|---|
| `--background` 页底 | 0.185 (`#181818`) |
| `--sidebar` 侧栏底 / `--surface-secondary` | 0.24 (`#212121`) |
| `--card` 卡片底 / `--surface-elevated` | 0.24 (`#212121`) |
| `--surface-tertiary` 次级卡片底 | 0.27 (`#282828`) |
| `--settings-segmented-thumb-bg` 分段选中 | 0.28 (`#2b2b2b`) |
| `--watchlist-chart-pane-selected-bg` 图表副图选中按钮（低饱和浅蓝） | 0.38 |
| `--accent` / `--muted` / `--secondary` | 0.24 |

两条硬规则：
1. **表面之间亮度步长控制在 +0.04 ~ +0.05**，卡片内分隔线再弱于外描边（当前 7% vs 10% 白 scrim）。
2. **几何 token 两主题通用，颜色 token 在 `.dark` 中显式给暗色分支**（含半透明叠加层换方向性 scrim），不要在组件上挂 `dark:` 类。

**已知特例（不要仿照）**：`capabilities/plugin-glyph.ts` 的六色装饰调色板（按插件名取色，非状态语义）、`NoticeToast.tsx` 普通成功提示的既有 `emerald-*` 底色。

---

## 三、圆角、阴影、浮层层叠与滚动条

### 圆角与阴影

| 场景 | 值 |
|---|---|
| 按钮（`Button` 组件） | `rounded-full`（胶囊/正圆，macOS 风格） |
| 快捷键提示 | `rounded-full` 胶囊，搭配 `bg-muted px-1.5 py-0.5 text-2xs` |
| 输入框、菜单、tooltip、列表行 hover 底 | `rounded-md` |
| 卡片、Dialog | `rounded-surface`（1rem） |
| 图标底座（glyph 容器） | `rounded-2xl` |

- 通用阴影只用四级全局变量，不手写 `shadow-*`（页面外框另用壳层专用 `--app-shell-page-shadow`）：`--surface-card-shadow`（普通卡片）< `--inset-card-shadow`（内容卡片）< `--popover-shadow`（菜单/浮层，配 `.popover-card`）< `--modal-shadow`（模态框）。
- **消息流内嵌卡片不带阴影**：改动总结卡与会话产物卡都用 `rounded-surface border border-border/70 bg-background` 靠描边划边界，不加 `.surface-card`。`.surface-card` 留给真正浮起的层（composer、浮层菜单、toast、模态）。
- **侧栏与主工作区容器（`SidebarInset`）**：主窗口使用 `contained` 容器，侧栏和主内容共同落在圆角页面表面内，内部以 0.5px 细线分隔，投影只画在整个页面容器外侧；进入设置页不切换外框投影。

### 浮层层叠顺序

- 通用弹层（`Select`、`DropdownMenu`、`ContextMenu`、`Dialog`、`Sheet`、`HoverCard`、`Tooltip`、组合框建议列表）统一 `z-50`，门户到 `document.body` 同属一个层叠上下文，同级由挂载先后自然叠放（后打开的在上，确保浮层内的 tooltip 盖住该浮层）。
- 新增浮层一律走 `z-50`；确需压过模态弹窗时先在此补档位并说明理由，不要在组件里自造数值。
- **已知高档位特例**：全局提示 `NoticeToast.tsx` 保持 `z-[120]`，确保操作反馈可盖过已打开的模态弹窗。
- 聊天区局部层叠（引用浮层 `z-15`、composer `z-20`、摘要卡 `z-25`、画中画 `z-30`、拖放遮罩 `z-50`）属于聊天区独立层叠上下文内的局部约定，见 [ui/chat.md](ui/chat.md) 与 [ui/browser.md](ui/browser.md)。

### 滚动条

全局规则写在 `styles/index.css` 的 `@layer base`，覆盖应用内所有滚动区（含插件界面）；内置浏览器与 MCP App 为独立文档，不受影响。

- **默认看不见**：静止时透明，指针进入该区域才显出 thumb（`scrollbar-width: thin`）。容器不用加任何类。
- **颜色**：thumb 一律 `--border-heavy`（浅色前景 12%、深色白 16%），轨道透明。聊天区自绘滚动条、公共 `ScrollArea`、`.scrollbar-visible` 与插件里常显的滚动条共用这一个 token，悬停或拖动时不加深。终端沿用 `--terminal-scrollbar*`。
- **方向写准**：单轴滚动只用 `overflow-y-auto` / `overflow-x-auto`，另一轴由全局规则抑制；在 CSS 中写 `overflow-y: auto` 时必须同步写 `overflow-x: hidden`（横向同理）。不滚动那一轴的内容须自行换行或截断。
- **例外**：完全不画滚动条用 `.scrollbar-none`（仅用于已有其他溢出提示的窄容器）；浮在内容上的覆盖式滚动条用公共 `ScrollArea`；需要常显 thumb 的小滚动区（如批量删除所选列表）加 `.scrollbar-visible`。
- **禁止手写 `::-webkit-scrollbar`**：全局已设 `scrollbar-color` / `scrollbar-width`，Chromium 会忽略该伪元素；唯一例外是 `.scrollbar-visible` 公共类内部。

---

## 四、聚焦环与基础交互原语

- 统一用软环体系：基础类加 `soft-ring`，按触发方式上色 `focus-visible:soft-ring-active`（或 `focus:` / `data-[highlighted]:`）。
- **禁止**新写 `focus-visible:ring-2 focus-visible:ring-ring` 硬环和 `ring-offset-*`。公共 React 控件统一用 `soft-ring`，调用方不得叠加第二套聚焦描边。
- `Dialog`（含滚动变体）、`Sheet`、`DropdownMenu`（含子菜单）与 `ContextMenu` 的内容容器，以及 `ScrollArea` 视口与消息列/页面级滚动容器统一加 `outline-none`（`index.css` 的 `@layer base` 亦对普通滚动容器兜底关闭默认 `outline`，不向输入/交互控件及显式声明 `soft-ring` 的元素生效），仅移除容器自身获焦时的浏览器默认外框，不向子元素继承；内部控件保留各自的键盘焦点提示，且不得取消焦点约束或关闭后的焦点恢复。下拉菜单鼠标关闭时归还焦点但不显键盘焦点框（`focusVisible: false`），键盘关闭时保留；关闭动画期间菜单项不响应指针、不拉回菜单动作交出的焦点。
- **Dialog**：遮罩消费 `--dialog-overlay`（浅色黑 25%、深色黑 45%）；长内容在距视口上下各 1rem 内滚动；触发器组合用 `asChild` 保留单个原生可聚焦控件；必须提供标题，缺省关闭按钮走核心文案 `common.close`；减少动态效果偏好下关闭动画。
- **原生 Checkbox**（反馈表单、批量管理等）：沿用原生 checkbox 语义，16px、`rounded-sm`、`border-input`，勾选时 `primary` / `primary-foreground`；必选项保持勾选并禁用且以透明度弱化；保留可访问名称、键盘切换及 `soft-ring`，勾选图标不拦指针。
- **Tooltip**：全局 400ms 悬停延迟、零跳过间隔、非交互提示且仅键盘焦点开启；鼠标关闭弹窗后的焦点恢复不误弹提示；关闭时立即卸载不播退场动画。

---

## 五、通用基础控件

### Button 档位

| size | 尺寸 | 场景 |
|---|---|---|
| `default` / `sm` / `lg` | `h-10` / `h-9` / `h-11` | 对话框、设置页、能力中心等标准场景 |
| `xs` | `h-8`, `text-xs` | 紧凑面板文字按钮（changes 提交、初始化） |
| `2xs` | `h-7`, `text-xs` | 标题栏 28px 控制行内的文字按钮（自选周期切换、指标入口） |
| `3xs` | `h-6`, `text-xs` | 带上下边框线的紧凑工具行内的文字按钮（配合行的 `py-1` 与边线各留 4px） |
| `icon` / `icon-sm` / `icon-lg` | `40` / `36` / `44px` | 标准图标按钮 |
| `icon-xs` | `28px` | 标题栏/工具条图标按钮 |
| `icon-2xs` | `24px` | 密集列表行内图标按钮（stage/unstage/删除） |

- **能用 `Button` 就不要手写 `<button>`**。合理的手写特例：整行点击的 Collapsible 触发器、分段控件（`SettingsSegmented`，以及自选标题栏复用 `.settings-segmented` 类）、内容区标签页、面包屑 tab、消息气泡上 20px 的 hover 微钮（`size-5 rounded-full`）、反馈截图投放方块。
- **工作树 Handoff 弹窗**：底部唯一主操作使用全宽 `rounded-md` 高对比圆角矩形；关闭由右上角关闭按钮与 Esc 承担，不并列放取消按钮。
- **分裂按钮**（工具条/面板「主操作 + 下拉箭头」，如文件预览栏的「打开位置」）：由两个 `Button` 组合，主操作保持 `icon-xs` 的 28px 高，箭头段宽 20px；主操作去右圆角、箭头段去左圆角并加语义边框；「打开位置/打开」外轮廓用 `rounded-md`，其余保持胶囊形；两个按钮各自提供可访问名称与独立聚焦态。

### 图标

- 图标库只用 `@tabler/icons-react`，lucide 已移除，不得重新引入。
- 默认 `stroke` 2、viewBox 24，16px（`size-4`）折算线宽约 1.33px 为全局基准粗细；需要同粗时才调线宽（一级图标栏 20px 用 `--app-shell-rail-icon-stroke: 1.6`；上下文侧栏导航行 16px 用 `--app-shell-context-icon-stroke: 1.6` 对齐 Codex 约 1px 细线）。
- 实心/选中态必须用 Tabler 的 `*Filled` 组件（如 `IconPinnedFilled`、`IconHeartFilled`、`IconPlayerStopFilled`、`IconCircleFilled`），不得给 outline 图标加 `fill` / `fill-current` 伪造。
- 仅在 Tabler `*Filled` 于实际尺寸确实失真时才允许自建 filled 图标，目前只有一级图标栏首页的 `IconHomeDoorFilled`（`components/react/AppShell.tsx`）。自建图标必须用 `@tabler/icons-react` 导出的 `createReactComponent` 生成，从同名图标改出并在文件注释与本条登记。
- 装饰性图标应提供 `aria-hidden="true"`；靠图标本身表意的控件必须在控件上提供 `aria-label`（纯图标按钮另配 tooltip）。
- 三级图标按钮不用 `--icon-tertiary` 半透明色（避免多段 path 交叠发深），改用不透明前景色加整枚 svg 的 `opacity: var(--icon-tertiary-opacity)`：`.app-shell-rail-button`、`.page-toolbar-button` 与 `.icon-button-tertiary` 已内置该处理。
- 重试/刷新/重新加载统一用 `IconRefresh`；恢复默认/撤销/丢弃改动用 `IconArrowBackUp`（不用 `IconRotate` / `IconRotateClockwise`）。
- 同名陷阱：置顶用 `IconPinned`（非 `IconPin`）；调节滑杆用 `IconAdjustmentsHorizontal`（非 `IconSettings2`）；左右切换用 `IconArrowsLeftRight`（非 `IconArrowLeftRight`）；圆内上箭头用 `IconCircleArrowUp`（非 `IconArrowUpCircle`）。
- 手写 SVG 字符串（`lib/file-icon-html.ts`、`lib/markdown-links.ts`、`MarkdownView`）必须照抄 Tabler 源 SVG 的几何（去掉不可见的 `M0 0h24v24H0z` 路径），不得自绘。

### 弹窗、Tooltip 与下拉菜单通用规则

- 确认弹窗与单值输入弹窗统一用公共 `ui/Dialog` 组合（标准确认框 `max-w-md`、取消 `ghost`、确认按动作选 `default` / `destructive`；单值输入打开聚焦全选、空值提交就地提示），不自制模态遮罩。
- tooltip 一律用 `ui/tooltip` 包裹，不用原生 `title` 属性（长文本截断看全名的辅助场景除外）。
- 下拉一律用 `ui/dropdown-menu` / `ui/select`，不自制浮层（文本选中浮层与小窗指数选择特例除外）。
- 同一对象同时提供右键与「更多」菜单时，右键应直接打开「更多」所用的同一个 `DropdownMenu`，复用相同内容、动画与定位，不另建两套菜单。
- 公共 Dropdown、子菜单、右键菜单与 Select 的内容高度上限统一取 288px（`max-h-72`）与当前弹出方向可用高度中的较小值；超出后只滚弹层内部并加 `overscroll-contain` 防穿透。带搜索框或固定标题的复杂菜单用纵向 `flex` 外壳，选项区用 `min-h-0 flex-1 overflow-y-auto`。
- 大面积滚动子菜单后方存在高对比内容会透出干扰阅读时，使用 `var(--popover)` 实色背景并关闭 `backdrop-filter`。
- 下拉菜单选项行高：单行用默认 `py-1.5` 或更紧的 `py-1`，双行（标题 + 描述）用 `py-1.5 gap-0.5`，不要加大到 `py-2`。

### 内容区标签页 vs 分类筛选标签

判断用哪一种：**标签正下方紧接着就是它控制的内容 → 内容区标签页（底边线）；标签与内容之间隔着搜索框、工具条或页头 → 分类筛选标签（填充）。**

- **内容区标签页**（同一详情页内切换独立内容分区，不参与导航历史）：
  - 标签条 `flex items-center gap-1 border-b border-border`，无背景阴影与竖线；
  - 单个标签手写 `<button type="button">`，`h-8 px-3 text-xs font-medium rounded-md rounded-b-none`，图标 `size-3.5 shrink-0`，间距 `gap-1.5`；
  - 未选 `text-muted-foreground hover:bg-accent hover:text-foreground`；选中 `text-foreground` 并用 `after:` 伪元素压 2px `bg-primary` 底条（`after:-bottom-px`）；
  - 聚焦环走 `soft-ring focus-visible:soft-ring-active`；可达性 `role="tablist"` / `role="tab"` + `aria-selected` / `role="tabpanel"` + `aria-labelledby`；最多带一个状态徽章或计数。
- **分类筛选标签**（如列表页顶部分类筛选）：
  - 几何 `h-8 rounded-lg px-3 text-sm`，间距 `gap-1`，无背景与底边线；
  - 选中 `bg-accent text-foreground`，未选 `text-muted-foreground hover:bg-accent/60 hover:text-foreground`；
  - 计数紧跟文字 `ml-1 text-muted-foreground`，不做徽章；可达性同上。

### 状态徽章

状态徽章表达一条记录的当前状态，只读、不可点击；直接手写 `<span>`，不要用 `Button` 拼装。

- 几何统一为 `inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium`；带图标时 `size-3 shrink-0`，运行中可加 `animate-spin`。
- 配色一律「`/10` 语义色浅底 + 同名语义前景色」（中性态用 `bg-muted text-muted-foreground`），不写 `dark:` 分支、不写调色板刻度色。
- 长度不确定的状态文本不截断；徽章不参与换行内的对齐基准线计算。

### 内部用户标记

标注「仅内部用户可用」，出现在账号卡片用户名后及各内部功能入口，不套用状态徽章规格：

- 统一使用 `InternalUserMark`（定义于 `components/react/settings/AccountSettings.tsx`），不在各处自行放 `<img>`。
- 矢量资源：彩色 `assets/company-mark.svg`、白色 `assets/company-mark-white.svg`；高度固定 `h-3.5`、`w-auto`（禁止 `size-*` 压成正方形）。
- 仅两档变体：默认 `brand` 彩色（明暗及中性灰底通用）、`onPrimary` 白色（仅用于 `primary` 蓝底之上）；不提供黑色变体。
- 必须带国际化悬浮说明与 `aria-label`，不可点击；同行名称用 `truncate`、标记自带 `shrink-0`；可见性由调用方按 `isInternalUser` 判定。

### 订阅等级徽标

只读、不可点击，出现在「选择主体」页、侧栏账号按钮与「切换组织」弹窗：

- 统一使用 `styles/index.css` 中的 `.plan-badge` 系列类，**按 `plan_key` 划分五档**（对齐 Web 端 `PlanLabel`，不按个人/团队主体类型硬套样式）：
  - 免费档 `.plan-badge-free`（`personal_free`、`business_free` 及缺失/未知 key 兜底）：浅中性底 + `border` 描边 + `muted-foreground` 文字；
  - 基础版 `.plan-badge-plus`（`personal_plus`）：品牌浅蓝底 + 品牌蓝字（消费 `--plan-badge-plus-bg` / `--plan-badge-plus-fg`，明暗主题各自标定）；
  - 专业版 `.plan-badge-pro`（`personal_pro`）：品牌蓝渐变底 + 白字；
  - 商业版 `.plan-badge-team`（`business_team`）：深藏青至品牌蓝渐变底 + 白字（暗色下叠 `--plan-badge-dark-border` 细边）；
  - 企业版 `.plan-badge-enterprise`（`business_enterprise`）：深藏青至香槟金渐变底 + 浅金字（暗色下叠 `--plan-badge-dark-border` 细边）。
- 标准套餐按 `plan_key` 走 `selectSubject.plans.*` 国际化键，非标准套餐回退后端 `plan_name`，不截断。
- 数据、文案与档位解析统一走 `packages/client/app/src/client/lib/login-subject.ts`（`resolveSubjectPlanLabel` / `resolveSubjectPlanVariant`）。

### 可交互 Toast

- 全局提示统一走 `components/react/NoticeToast.tsx`（经 `application.foundation.notices` 触发），门户到 `document.body`；同一作用域同一时刻只展示一条，后到提示替换前一条并清理旧计时器。
- 带撤销、跳转等操作的交互 toast 使用 `popover` 实色背景、语义边框与 `rounded-full`，右侧提供 `icon-2xs` 关闭按钮，操作以正文中的 `text-primary` 内联按钮呈现（不扩成按钮组或确认框）；含可点击词的句子统一用 Intlify `messages.renderParts` 拼装，不得手工按中文语序拼接字符串或渲染 HTML。操作回调失败必须另发错误 toast。
- 展示时长：普通提示默认 2.4 秒，交互提示默认 6 秒，点击操作或关闭后立即消失。
- 层级与底色：组件目前保持 `z-[120]`（盖过模态弹窗）；错误提示使用 `border-destructive/30 bg-popover text-destructive`，普通成功提示保留既有 `emerald-*` 浅/深色底作为已知特例（不要在其他组件仿照）。

---

## 六、全局自检清单

提交 UI 改动前过一遍（基础红线由 `tests/ui-style-guard.test.ts` 自动守卫）：

1. 有没有新增 `text-[Npx]`、调色板刻度色（如 `red-500`、`emerald-700`）或手写 `font-size`？
2. 同语义角色的字号与既有视图一致吗？新增自定义字号 token 是否已登记进 `lib/utils.ts` 的 `extendTailwindMerge`？
3. hover/聚焦态是否使用语义色 + `soft-ring`？有没有误写硬环（`focus-visible:ring-2` / `ring-offset-*`）或给 hover 变色加 `transition-colors`？
4. 新按钮是否使用 `Button` 组件档位？图标是否全用 `@tabler/icons-react`？
5. 改的是设置页吗？是否已读 [ui/settings.md](ui/settings.md)，且页头/分组/行全部由 `SettingsPage` / `SettingsGroup` / `SettingsRow` 提供？
6. 改到特定领域页面时，是否已核对对应子规范，并检查明暗两个主题？

### 自选列表列交互

- 全部列允许拖动表头右边界调整宽度；代码默认/最小/最大为 82/64/160px，名称为 90/52/240px，现价为 80/60/180px，涨幅和详细数字为 70/60/180px，两日图为 80/64/240px，一周日 K 为 56/48/240px，均含内距。未手调的详细数字列仅在上限内自动扩宽，手调后锁定。
- 仅表头画列间竖线：以右缘向内的 2px inset 阴影绘制，不使用真实右边框，避免 `border-collapse` 的共享边框在横向滚动时从 sticky 单元格边缘透出后方内容。列宽与边界位置不变。右缘内侧 8px 热区消费 `--watchlist-column-resize-hit`，光标为 col-resize；数据行无竖线。
- 代码、名称两列固定顺序并吸附左侧，分栏最小宽度为其当前宽度之和；其余列从表头拖动超过 4px 后整列横向移动，使用 `--watchlist-column-drag-bg` 高亮，在表格视口内裁切且不得盖住固定列。邻列实时让位；进入可移动区左右边缘内侧 64px 时渐进自动滚动（窄区域最多各占一半），鼠标越过边界后继续以最高 600px/s 向对应方向滚动，不要求精准停在边线上。Escape 或取消还原。
- 涨跌幅类列悬停时，整列数据格铺热力底色并使用统一文字色；底色按幅度分档，缺失值不铺色；列拖动/改宽手势期间不响应悬停，指针移到别的列或离开表格即清除。多栏列表的同一涨跌幅列同步铺色。
- 表头右侧的「设置表头」图标打开列管理菜单；代码、名称始终显示且固定在左侧，其他行情、指标和图表列可逐项显示/隐藏。隐藏列不参与当前表格的拖动与排序，恢复显示时回到保存的顺序。
- 代码与名称支持点击表头排序：代码按完整代码字符串排序，名称按当前运行时语言的本地化规则排序；缺失名称始终排在末尾。排序仍按降序、升序、恢复原顺序三态循环。
- 列可见性、可移动列顺序和手动列宽按设备保存；未保存过配置时沿用当前默认列清单，新版本新增列默认显示。切换预设与离页重入都读取同一份设备配置。
