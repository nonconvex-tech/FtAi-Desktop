# @ftai/design-system

FtAi Desktop 的设计系统，也是 UI 规范的唯一真源：token、Tailwind v4 预设、内置交互的基础组件，以及下面这些跨组件的通用规则。应用（`packages/client/app`）与一方插件的界面都按这里写；基础规范与组件用法看 Storybook（`apps/design-system`）。

| 文件 | 内容 |
|---|---|
| `src/tokens.css` | 全部 token：原子层、语义层（每个主题作用域上重新声明）、字体、圆角、层级、动效。纯 CSS 自定义属性 |
| `src/strict.css` | 清空 Tailwind 默认的调色板、字号、圆角、阴影、缓动与动画，只留透明、currentColor、黑、白 |
| `src/extend.css` | 把 token 登记成 Tailwind 档位（`@theme inline`），焦点、按压、点击区域补齐（`hit-area`）等工具类，动画，减少动态效果时的处理；`@source` 扫描本包的组件 |
| `src/theme.css` | 完整预设：tokens.css、strict.css、extend.css，加深色变体与基础样式 |
| `src/index.ts` | 基础组件与 `cn()`：Button、IconButton、ButtonGroup、FieldButton、Disclosure、Spinner、Badge、CountBadge、Chip、Skeleton、SkeletonText、Pending、EmptyState、Tabs 系列、SegmentedControl、Checkbox、Switch、Input、Textarea、NumberField、Field、Card 系列、ListRow、Kbd、Progress、ProgressRing、Dialog 系列与 ConfirmDialog、Tooltip、InfoHint、Popover 系列、DropdownMenu 系列、ContextMenu 系列、HoverCard 系列、Select、Slider、ScrollArea、Toaster；弹层的通用设施 PortalContainerProvider（挂载点）、ComponentTextProvider（组件自带的文字）、EscapeLayer（Esc 交还）、openDialogs 与 DialogOpenMark（打开中的对话框计数）（源码在 `src/components/`、`src/lib/`） |

## 谁在用

- **应用**：`packages/client/app/src/client/styles/index.css` 引入 `tokens.css` 与 `extend.css`。应用还在用 Tailwind 默认的调色板、字号与圆角档，所以不引入清空默认值的 `strict.css`。应用自己的旧名（`--accent`、`--secondary`、`--sidebar-row-fill`、`--app-motion-*` 等）在那里做别名，组件级 token 也留在那里。组件与 `cn()` 从 `@ftai/design-system` 引入，应用里不再有第二份 Button、Skeleton、Input、Textarea、Switch、弹层组件或 `cn`。应用在根部挂 `TooltipProvider` 与 `ComponentTextProvider`（关闭、取消等文字取核心文案，切换语言即时生效），辅助小窗与视频全屏用 `PortalContainerProvider` 把弹层挂到自己的文档里；新功能引导据 `openDialogs` 给打开中的对话框让位。
- **插件**：插件 SDK 的 `@ftai/plugin-sdk/app` 声明组件类型，应用的 `public-api.ts` 把本包的组件交给插件，一方插件与第三方插件用的是同一份实现。SDK 公开的 token 名（`packages/plugin-sdk/src/tokens.ts`）由应用样式表保证存在，`tests/plugin-design-tokens.test.ts` 会顺着上面的 `@import` 核对。
- **Storybook 与展板**：`apps/design-system` 是独立安装的工程（自带 lockfile，Storybook 依赖不进主仓的锁文件），经 `link:` 引用本包，样式入口在 `@import "tailwindcss"` 之后引入 theme.css。`link:` 不安装本包的依赖，组件的 import 由 Storybook 一侧解析：Vite 的 `resolve.dedupe` 与 tsconfig 的 `paths` 都指向 `apps/design-system/node_modules`，React、Radix 只有一份。

组件的依赖写在本包的 `peerDependencies`，主仓的 pnpm 据此安装；Storybook 不会读它。**组件新增依赖时两处各声明一次**：本包 `package.json` 的 `peerDependencies`，以及 `apps/design-system/package.json` 的 `dependencies`，版本一致。

```bash
pnpm --dir apps/design-system install
pnpm --dir apps/design-system storybook      # http://localhost:6106
pnpm --dir apps/design-system build:board    # 展板静态文件 → apps/design-system/dist/board
```

## 改 token

- 取值只在 `src/tokens.css` 改。新增 token 先在这里定名与取值，要用类名时再到 `src/extend.css` 的 `@theme inline` 登记映射，应用与 Storybook 同时可用；应用 `index.css` 只登记应用自己的旧名与组件级 token。
- 语义层沿用已公开的名字，换值不换名。插件 SDK 公开的 token 名不能改名或删除。
- 为对比度单列的语义 token：`--border-control`（`-hover`）是复选框这类小控件的外框，控件边界只靠这圈描边表明，对底色 ≥ 3:1，输入框仍用 `--input`；`--link-strong`、`--success-strong`、`--warning-strong`、`--destructive-strong`、`--info-strong` 是压在同色浅底上的小字（徽标），语义色向正文色靠 10%，两种主题下落在页面底、侧栏、卡片上对浅底都 ≥ 4.5:1。
- 改完跑应用的 `pnpm typecheck` 与 `tests/plugin-design-tokens.test.ts`，在 Storybook 里切浅色、深色各看一遍，再在开发版里核对主窗口。

## 在应用里怎么写

- **颜色**：只用语义 token，不写调色板刻度类（`red-500`）和 hex / rgb 字面量；不在组件上挂 `dark:` 类，深色取值由 token 自己切换。状态色的浅底用 `/10`（如 `bg-success/10 text-success`）。
- **主色与危险色分文字和底色**：`primary` 只作主操作的底色（上面压 `primary-foreground`），链接、内联操作、强调文字与强调图标一律用 `text-link` / `var(--link)`，不用 `text-primary`——深色下主色压白字够了，当文字对页底就不够。唯一例外是主色卡片上的白底反色按钮（`bg-primary-foreground text-primary`），它是主色压白字的反面。危险操作同理：错误文字与图标用 `text-destructive`，实心危险按钮用 `bg-destructive-solid`（悬停 `bg-destructive-solid-hover`、按下 `bg-destructive-solid-pressed`，两个主题都是一档比一档暗）压 `destructive-foreground`；不带字的圆点、竖条可以直接用 `bg-destructive`。
- **状态指示灯与文字语义色分开**：`success` / `warning` 管浅底文字与药丸标签的可读性；6–10px 的圆点与图标角标用应用里的 `--status-online` / `--status-pending` / `--status-error` / `--status-idle`。叠在图标右下角的角标一律圆形，带 `ring-[1.5px] ring-sidebar`（及底色 `bg-sidebar`）与下层线条分开。
- **焦点环**：设计系统的 `focus-ring` 在应用里写作 `soft-ring focus-visible:soft-ring-active`（子元素获焦时用 `has-[:focus-visible]:soft-ring-active`）。文本输入类控件自动画成 `focus-field` 的样子（强调色描边加 3px 柔光）。贴边会被裁切的整行把外框内收 2px（`outline-offset: -2px`）。菜单项、建议列表这类鼠标悬停也会高亮的行只用底色，不挂焦点环，也不用 `focus:` 触发。不写 `focus-visible:ring-2` 硬环和 `ring-offset-*`，公共控件已经带焦点环，调用方不再叠第二套。
- **自定义档位与 `cn()`**：`@theme inline` 里单词型的档位 tailwind-merge 读不到。字号（`text-nav`、`text-composer`、`text-chat`、`text-chat-code` 与本包的 7 档）会被当成文字颜色，和 `text-muted-foreground` 合并时被删掉、静默回落到继承字号；控件高度 `--spacing-control-*` 不登记时 `h-control-lg` 不算高度类，和 `h-7` 合并时两个都留下、谁生效看样式表的先后；阴影 `--shadow-*` 会被当成阴影颜色。新增这类档位必须同步登记到 `src/lib/cn.ts` 的 `extendTailwindMerge`（`tests/ui-style-guard.test.ts` 会核对）。不新增 `text-[Npx]`，也不在 `<style>` 里手写 `font-size`。
- **已知特例（不要仿照）**：`capabilities/plugin-glyph.ts` 按插件名取色的六色装饰调色板。文件类型图标的品牌色（`lib/file-icon-metadata.ts`）认的是文件类型，不随主题变化，`palette-scale` 守卫豁免这一个文件。

## 图标

- 只用 `@tabler/icons-react`，lucide 已移除，不再引入。默认 `stroke` 2、viewBox 24，16px（`size-4`）折算线宽约 1.33px 为全局基准；要同粗时才调线宽。
- 实心或选中态用 Tabler 的 `*Filled` 组件（`IconPinnedFilled`、`IconPlayerStopFilled` 等），不给线框图标加 `fill` 伪造。Tabler 的 `*Filled` 在实际尺寸确实失真时才自建，用 `createReactComponent` 从同名图标改出，并在文件注释里写明（目前只有一级图标栏首页的 `IconHomeDoorFilled`）。
- 装饰图标加 `aria-hidden="true"`；靠图标表意的控件在控件上给 `aria-label`，纯图标按钮另配 Tooltip。
- 图标不用半透明的颜色（如 `--icon-tertiary`），多段 path 交叠处会发深。次级的图标按钮用 `subtle`，它的次级文字色是不透明的灰；侧边导航栏的 `.app-shell-rail-button` 用不透明前景色加整枚 svg 的 `opacity: var(--icon-tertiary-opacity)`。
- 重试、刷新、重新加载用 `IconRefresh`；恢复默认、撤销、丢弃改动用 `IconArrowBackUp`（不用 `IconRotate`）。
- 同名陷阱：置顶用 `IconPinned`（不是 `IconPin`）；调节滑杆用 `IconAdjustmentsHorizontal`（不是 `IconSettings2`）；左右切换用 `IconArrowsLeftRight`（不是 `IconArrowLeftRight`）；圆内上箭头用 `IconCircleArrowUp`（不是 `IconArrowUpCircle`）。
- 手写的 SVG 字符串（`lib/file-icon-html.ts`、`lib/markdown-links.ts`、`MarkdownView`）照抄 Tabler 源 SVG 的几何，去掉不可见的 `M0 0h24v24H0z` 路径，不自绘。

## 滚动条

全局规则在应用 `index.css` 的 `@layer base`，覆盖应用内所有滚动区（含插件界面）；内置浏览器与 MCP App 是独立文档，不受影响。

- 默认看不见：静止时透明，指针进入该区域才显出 thumb（`scrollbar-width: thin`），容器不用加类。
- thumb 一律 `--border-strong`（浅色前景 18%、深色白 18%），轨道透明，悬停或拖动时不加深。自绘滚动条、公共 `ScrollArea`、`.scrollbar-visible` 与插件里常显的滚动条共用它；终端沿用 `--terminal-scrollbar*`。
- 单轴滚动只用 `overflow-y-auto` / `overflow-x-auto`，另一轴由全局规则抑制；CSS 里写 `overflow-y: auto` 时同步写 `overflow-x: hidden`（横向同理），不滚动那一轴的内容自己换行或截断。
- 例外：完全不画滚动条用 `.scrollbar-none`（只给已有其他溢出提示的窄容器）；浮在内容上的覆盖式滚动条用公共 `ScrollArea`；要常显 thumb 的小滚动区加 `.scrollbar-visible`。
- 不手写 `::-webkit-scrollbar`：设了 `scrollbar-color` / `scrollbar-width` 后 Chromium 会忽略它，唯一例外是 `.scrollbar-visible` 内部。

## 按钮

- 能用 `Button` 就不手写 `<button>`；纯图标按钮用 `IconButton`（正圆，`label` 必填并另配 Tooltip）。分段控件与内容区标签页用 `SegmentedControl`、`Tabs`。
- 设计系统缺某种用途时补组件，不开手写的豁免。先按用途找组件，不按尺寸凑档位：
  - 嵌在内容里、放不下一整档控件的图标操作（消息操作行、列表预览里的行内删除、正文行尾的展开键、小窗画面上的控制键）→ `IconButton` 的 `inline` 档；
  - 附加在输入框上的对象（引用、选区、目标）和它的移除键 → `Chip`，移除键是芯片自带的；
  - 数值的加减 → `NumberField`，步进键是输入框的一部分；
  - 解释一个词或指标的「?」→ `InfoHint`，它是注脚，不是按钮；
  - 工具栏、标题栏、列表行内、输入框工具栏里的次级操作（平时灰、悬停变正文色）→ `variant="subtle"`，不在调用处写 `text-muted-foreground`；
  - 长得像输入框、点开是弹出层或菜单的选择（带搜索的列表、日期）→ `FieldButton`；选项是一张简单列表时用 `Select`；
  - 连成一体的几个按钮（分裂按钮「主操作 + 下拉箭头」）→ `ButtonGroup`；
  - 默认收起的次要内容（表单里的「高级」、错误里的「技术详情」、展开看全部的结果列表）→ `Disclosure`，不用原生 `<details>` / `<summary>`；
  - 用途在上面都找不到时，先补组件或档位（写规格、在 Storybook 里给出示例），再改页面。
- 仍可手写 `<button>` 的只有组件表达不了的交互面：整行点击的折叠触发器、面包屑 tab、截图投放方块。手写的带上 `focus-ring`，底色用 `hover:bg-hover` / `active:bg-pressed`。
- 外观：`primary`、`secondary`、`outline`、`ghost`、`subtle`、`destructive`、`destructive-ghost`、`link`。一组操作里只放一个 `primary`，其余显式写出；不写时是 `secondary`。
  - 主操作只有 `primary` 一种颜色，不用 `bg-foreground` 做黑底按钮。
  - 按钮只有危险操作带颜色（`destructive`、`destructive-ghost`）。警告、成功等状态用 `Badge` 或图标表达，按钮本身用 `secondary`、`outline` 或 `subtle`。
  - 浮在图片、画面、嵌入内容上的按钮用 `secondary`。
  - 形状：文字按钮一律胶囊、图标按钮一律正圆，工具栏、侧栏、标题栏里也一样。圆角矩形留给行、导航项与输入框：侧边导航栏的入口是导航项，不是按钮。
- 尺寸：`xs` 24 / `sm` 28 / `md` 32 / `lg` 36 / `xl` 40px，同一行的控件用同一档。按钮里的图标尺寸随档位，不另写：`xs` 14px，`sm`、`md` 16px，`lg` 16px（IconButton 18px），`xl` 18px（IconButton 20px）。`IconButton` 另有 `inline` 档：20px、图标 14px，只给嵌在内容里的图标操作；工具栏、标题栏、表单里的图标按钮仍从 `xs` 起。比 24px 小的可点元素用 `hit-area` 把点击区域补到 24×24（透明伪元素，以元素为中心、不占布局），`inline` 档与芯片的移除键、说明提示已内置。
- 外观只由 `variant` 与 `size` 决定，`className` 里不写颜色（`bg-*`、`text-<颜色>`、`border-*`、`ring-*`）、字号字重、圆角、阴影、缩放与图标尺寸（`[&_svg]:size-*`），带不带 `hover:` 等前缀都一样：这些会盖掉设计系统的取值，同一页里就出现两种按钮。缺某种外观时补 `variant` 或组件，不在调用处改；`className` 只放布局（外边距、宽度、对齐、定位、显隐）。
- 尺寸只用 `size` 选，`className` 里不写高度（`size-*`、`h-*`、`min-h-*`、`max-h-*`），`IconButton` 也不写宽度（`w-*`、`min-w-*`、`max-w-*`）：档位的高宽与这些类同时在时，谁生效看样式表里的先后，写了也可能不生效。文字按钮的宽度不归档位管，`w-full`、最小宽度、分裂按钮 20px 的箭头段照写。只有图标、又要和带文字时是同一个元素的按钮（如计数出现时变宽），用 `sm` 档加 `px-1.5`：6px 内边距加 16px 图标正好是 28px 的方块。
- 异步操作传 `loading`，有异步状态的按钮始终传（空闲时 `false`）：传了才有保留宽度的内容层，不传时图标与文字直接是按钮的子元素，调用方的 flex 类与 `> svg` 选择器照常生效。
- 分裂按钮（「主操作 + 下拉箭头」）用 `ButtonGroup` 包两个同 `variant`、同 `size` 的按钮：组件去掉接缝一侧的圆角、画分隔线、关掉组内的按压缩放，调用方不写圆角与描边；箭头段是 `Button` 加 `w-5 px-0`（20px 宽）；两段各有可访问名称与独立焦点。

## 弹窗、菜单与 Tooltip

- 对话框用 `Dialog` + `DialogContent`，不自制遮罩：标题经 `title` 必填（读屏朗读的名称），说明经 `description`；正文放 `DialogBody`（超出时只有它滚动），按钮放 `DialogFooter`（右对齐，次要在左、主要在右，`md` 档）；底部留白由外壳给，没有按钮栏的对话框不用自己补。宽度三档 `sm` 400 / `md` 480（默认）/ `lg` 640px。
- 只问「要不要继续」用 `ConfirmDialog`：`sm` 宽、没有右上角关闭、点遮罩不关闭，Esc 等同取消；`destructive` 时确认按钮实心危险色、打开默认聚焦「取消」；`onConfirm` 返回 Promise 时确认按钮转圈、对话框关不掉，完成后关闭，失败保持打开。单值输入框打开时聚焦并全选，空值提交就地提示。
- Tooltip 用 `<Tooltip content shortcut>{触发元素}</Tooltip>`，不用原生 `title`（长文本截断后看全名的辅助场景除外）。提示只是标签：富内容、可交互的预览用 `HoverCard`，要点击才出现的用 `Popover`。解释一个词或指标用 `InfoHint`：一两句话传 `content` 悬停即看，几段文字的说明不塞进提示，点击打开 `Popover` 或 `Dialog`（套 `PopoverTrigger` / `DialogTrigger asChild`）。
- 下拉一律用 `DropdownMenu` / `Select`，不自制浮层（文本选中浮层与小窗指数选择除外）。同一对象同时有右键菜单与「更多」菜单时，右键直接打开同一个 `DropdownMenu`，内容、动画与定位都复用。菜单项的图标经 `icon`、快捷键经 `shortcut`，危险操作加 `destructive`，没有图标的项加 `inset` 与有图标的对齐。勾选项默认只画对勾，长的多选清单加 `box` 画成复选框方框，部分选中时 `checked="indeterminate"` 显示横线。菜单项一行截断，第二行说明经 `description`；读不全会选错的选项（安全审批的选项、带说明的模式选择）加 `multiline`，标题与说明折行，所在菜单固定 320px 宽。
- Radix 只有本包直接依赖，应用与插件不引入 `@radix-ui/*`：各自引入时本机装了两份依赖就会拿到另一份 Radix，和本包组件混用时 Context 对不上、弹层叠放互相看不见。组件表达不了的特殊层用本包转出的 `DialogPrimitive`、`PopoverPrimitive`、`SliderPrimitive` 自拼，配本包的 `usePortalContainer`、`EscapeLayer`（`{...layer}` 展开到内容上）与 `DialogOpenMark`，范例见应用的 `SearchDialog.tsx`。现有的特殊层：搜索面板、图片灯箱（窗口顶部的检索面板、全屏查看，对话框外壳表达不了）、新功能引导卡片（虚拟锚点加箭头）、输入框工具栏的思考强度滑块（四档带刻度，本包的 Slider 是连续取值）。原语不经插件 SDK 公开。
- 引导卡片、提示卡片用普通弹层底色（与 `Popover` 一致），按钮用 `primary` 加 `ghost`；不做主色底、反色按钮的卡片。
- 带搜索框或固定标题的复杂菜单用纵向 `flex` 外壳，选项区 `min-h-0 flex-1 overflow-y-auto`。
- 开着的弹层按 Esc 只关最上面一层；提示开着时按 Esc 只撤下提示，同一次按键继续交给下层（对话框、停止键）。鼠标关闭菜单后焦点回到触发器但不显示焦点框，键盘关闭时保留；关闭动画期间菜单项不响应指针。

## 内容区标签页与分类筛选

标签正下方紧接着就是它控制的内容 → 内容区标签页（底边线）；标签与内容之间隔着搜索框、工具条或页头 → 分类筛选（填充）。

新代码的内容区标签页用 `Tabs`，2–5 个互斥选项的切换用 `SegmentedControl`。下面是存量手写写法的规格，第 3 阶段替换。

- **内容区标签页**（同一详情页内切换独立内容分区，不进导航历史）：标签条 `flex items-center gap-1 border-b border-border`，无背景、阴影与竖线；单个标签手写 `<button type="button">`，`h-8 px-3 text-xs font-medium rounded-md rounded-b-none`，图标 `size-3.5 shrink-0`、间距 `gap-1.5`；未选 `text-muted-foreground hover:bg-accent hover:text-foreground`，选中 `text-foreground` 并用 `after:` 伪元素压 2px `bg-primary` 底条（`after:-bottom-px`）；可达性 `role="tablist"` / `role="tab"` + `aria-selected` / `role="tabpanel"` + `aria-labelledby`；最多带一个状态徽章或计数。
- **分类筛选**（如列表页顶部）：`h-8 rounded-lg px-3 text-sm`，间距 `gap-1`，无背景与底边线；选中 `bg-accent text-foreground`，未选 `text-muted-foreground hover:bg-accent/60 hover:text-foreground`；计数紧跟文字 `ml-1 text-muted-foreground`，不做徽章；可达性同上。

## 状态徽章

状态徽章表达一条记录的当前状态，只读、不可点击，用 `Badge`（计数用 `CountBadge`），不用 `Button` 拼。下面是存量手写徽章的规格，第 3 阶段替换。

- 几何 `inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium`；带图标时 `size-3 shrink-0`，进行中可加 `animate-spin`。
- 配色一律「`/10` 语义色浅底 + 同名语义前景色」，中性态 `bg-muted text-muted-foreground`。
- 长度不定的状态文本不截断。

## Toast

- 应用的全局提示经 `application.foundation.notices` 触发：控制器持有列表（最新在前，最多 3 条，第 4 条进来时最旧的一条以 `replaced` 移出）并定显示时长，`NoticeToast` 把列表交给本包的 `Toaster` 展示。插件经 `useShellNotice` 发同一种提示。
- 带撤销、跳转等操作的提示带关闭按钮；操作只有一个时用 `action`，句子里有可点击词时用 Intlify 的 `messages.renderParts` 拼装内联按钮，不按中文语序手拼字符串，也不渲染 HTML。操作回调失败另发一条错误提示。
- `page` 提示（账号页整体、部分设置子页与弹窗）把提示区下移到顶栏下方（`top-12`）。

## 组件默认值

组件自带、影响用户可见结果的默认值（Wiki `设计/目标设计系统.md` 的「组件默认值」与此一致）：

- **Button**：默认 `secondary`、`md`（32px）。悬停瞬时变色；按下底色深一档并缩到 0.97（`--press-scale`，`IconButton` 是 0.92 的 `--press-scale-icon`），按下 60ms、松开 160ms 弹簧回弹；打开弹层的按钮（带 `aria-haspopup`：下拉菜单、弹出层、对话框的触发器）按下只深底色、不缩放；禁用时 40% 不透明。`loading` 立即拦截点击并保留焦点，300ms 后显示 spinner，至少停留 400ms，文字淡出但宽度不变。`IconButton` 默认 `ghost`。
- **subtle**：平时次级文字色，悬停、按下、打开了菜单或弹出层（`aria-haspopup` 且 `aria-expanded`）、切换开着（`aria-pressed`）时变正文色并加底色；侧栏开关这类展开面板的按钮展开时不带底色。
- **FieldButton**：默认 `md`（32px），占满容器宽度；外观与 `Select` 的触发器同一份，同样有 `borderless`；前置图标随档位；没有值时显示 `placeholder`；不缩放。
- **Disclosure**：默认收起、`sm` 档（28px）；标题是 `subtle` 按钮，最宽占满外层、超出一行截断，右箭头展开时转 90°（`--duration-base`，减少动态效果时不转）；收起时内容 `hidden` 不卸载，展开时淡入，不做高度动画；标题按钮带 `aria-expanded`、`aria-controls`。
- **ButtonGroup**：接缝一侧去圆角，后一段压住前一段 1px，接缝是当前文字色 20% 的分隔线；组内按钮按下不缩放。
- **Spinner**：0.8 秒一圈，减少动态效果时放慢到 1.6 秒；默认 16px。
- **Skeleton**：光泽 1.6 秒扫过一轮，减少动态效果时是静止的底色；`SkeletonText` 默认 3 行，末行 60% 宽。`Pending` 与按钮同一节奏：300ms 内到达不显示骨架，显示后至少 400ms。
- **Badge**：8% 语义色浅底加加深一档的同色文字（`--*-strong`，`primary` 用 `--link-strong`），两种主题下放在页面底、侧栏、卡片上文字对浅底都 ≥ 4.5:1；`dot="pulse"` 的外圈 1 秒呼吸一次，减少动态效果时隐藏。`CountBadge` 超过 99 显示「99+」，为 0 时照常显示。
- **EmptyState**：出现时淡入 220ms，不位移；`compact` 用于窄面板。
- **Tabs**：默认 `md`（36px、13px 字），另有 `sm`（28px、12px 字）给小窗顶栏、窄面板这类放不下默认档的地方。放进自带底边线的顶栏时，`TabsList` 传 `divider={false}`，指示条压在顶栏的底边线上，不画第二条线。Tab 键只停在选中的标签，方向键切换即选中，跳过禁用项；指示条 220ms 滑到新标签（`--duration-move`，减少动态效果时直接跳到位）；面板切换淡入。
- **SegmentedControl**：默认 `md`（32px），另有 `sm`（28px）；滑块 220ms 滑到选中项，减少动态效果时直接跳到位。滑块与轨道的对比不到 3:1，不另加描边：选中项还靠文字颜色（正文色对次级文字色）区分。
- **IconButton `inline`**：外观 20px、图标 14px，点击区域 24×24（`hit-area`）；其余交互与其他档位相同。
- **Chip**：一档 28px（与 `sm` 按钮同高），muted 底、12px 文字，标签一行截断，图标 14px；本体不可点、没有 hover。传 `onRemove` 时末尾常驻移除键（`inline` 档，带同文案提示），宽度一直占着；焦点在芯片上时 Backspace / Delete 同样移除，移除后的焦点由调用方安排。本体获焦时焦点框画在整枚芯片上。
- **Checkbox**：未选时的外框用 `--border-control`（小控件描边，对底色 ≥ 3:1，hover 加深到 `--border-control-hover`）；勾选时对勾 160ms 描画出现，取消时 100ms 淡出；`indeterminate` 显示横线。

- **Input / Textarea**：Input 默认 `md`（32px）、撑满容器宽度，五档与 Button、Select 同名同高（`xs` 24 / `sm` 28 / `md` 32 / `lg` 36 / `xl` 40px），同一行的控件取同一档。`borderless` 是无边框形态：没有描边、底色、hover 与聚焦柔光，几何与同档有边框的一致，错误态仍显示红色描边；只用在外层容器已给出边界的地方（工具栏里的查找框、设置行里的数字框），单独放的输入框不用。hover 描边瞬时加深一档，聚焦与错误态不响应 hover；聚焦时描边换强调色加 3px 柔光（`focus-field`），出现时不加过渡；错误态描边与柔光换成 destructive，`shakeKey` 每变一次抖一次；禁用 40% 不透明。Textarea 默认 3 行，`autoGrow` 随内容增高到 8 行封顶，高度跟手不做动画。
- **NumberField**：五档同 Input。键入时只改草稿，失焦或回车时提交；空值或解析不出数字回到原值，超出 `min` / `max` 收到边界，按 `step` 对齐（以 `min` 为起点），调用方拿到的总是合法值，值没变时不回调。只能键入数字（`min` 小于 0 或没有 `min` 时允许负号，`step` 带小数时允许小数点）。↑ / ↓ 一个步长、PageUp / PageDown 十个、Home / End 到上下限，立即提交；回车不提交外层表单；不响应滚轮。步进键竖排在后缀里，悬停或聚焦时出现、位置一直占着，到边界时禁用，不进 Tab 顺序、按下不夺焦点；禁用时不显示。读屏按 spinbutton 读出当前值与上下限。
- **Field**：有 `error` 时错误文字替换提示文字，160ms 淡入，换一句错误重新淡入；里面的 Input、Textarea 自动连上标签、提示与错误态。
- **Switch**：轨道 36×20（`sm` 28×16）；关闭态轨道用 `--border-control`，两种主题下对周围底色与白色滑块都 ≥ 3:1；切换时滑块 160ms 弹簧滑到另一端，轨道色同步渐变；按下滑块横向拉宽（`md` 4px、`sm` 3px），减少动态效果时不拉宽；没有 hover 态。开关即时生效，需要「保存」的表单里用 Checkbox。
- **Card**：`plain` 靠描边划界，`raised` 用阴影，`interactive` 整卡可点：hover 描边加深、按下叠一层按下状态色，不做按压缩放；颜色变化全部瞬时。
- **ListRow**：32px（`compact` 28px）；行尾操作在悬停、键盘聚焦或它的菜单打开时出现并替换行尾信息；选中 `bg-selected` 加粗，按下只换底色，不缩放。
- **Progress / ProgressRing**：进度条 4px，值变化 220ms 过渡；不传值为不确定进度。环形进度与 Spinner 同档（14 / 16 / 20px），不知道进度时用 Spinner。
- **Kbd**：键名写语义名（`mod`、`enter`），也认键盘事件的 key 小写（`arrowup`、`escape`）；macOS 显示符号、修饰键按 ⌃ ⌥ ⇧ ⌘ 排，Windows / Linux 显示 Ctrl、Alt、Shift、Enter 这类英文词、按 Ctrl → Alt → Shift 排。页面内容里的快捷键提示用它；提示气泡与菜单项的快捷键经组件的 `shortcut`。

- **Dialog**：遮罩淡入 220ms、淡出 160ms；内容上浮 8px 并从 97% 放大，300ms 进场、160ms 退场；最高到视口上下各留 16px。
- **ConfirmDialog**：见「弹窗、菜单与 Tooltip」；按钮文字默认「确认」「取消」（应用取核心文案）。
- **Tooltip**：首次悬停 400ms 出现，关闭后 300ms 内移到相邻目标零延迟替换且不播进场；只有最近一次输入来自键盘、指针不在上面时才因聚焦弹出；反色、最宽 240px，关闭立即消失。
- **InfoHint**：「?」圆圈 1em（不小于 12px），对齐文字中线，点击区域 24×24；次级文字色，悬停或键盘聚焦时变成正文色，没有底色、不缩放。`content` 悬停或聚焦时以提示显示，并常驻在隐藏节点里作读屏描述；不传时提示显示 `label`。
- **Popover / HoverCard**：从触发点长出来，位移 4px 并从 96% 放大，160ms 进场，退场只淡出 100ms；Popover 默认宽 320px、HoverCard 256px，内边距 12px。HoverCard 悬停约 0.7 秒出现、移开 0.3 秒收起。
- **DropdownMenu / ContextMenu**：下拉菜单动效同 Popover，默认在触发器下方左对齐（`align="start"`）；右键菜单进场不播动画、在指针处直接出现，退场同样淡出。宽 180–320px，最高 288px 内部滚动；菜单项 28px，一行截断，带说明时两行随内容增高；有 `multiline` 项的菜单固定 320px 宽，该项折行不截断。
- **Select**：触发器默认 `md`（32px），五档同 Input，外框与聚焦光晕同 Input；`borderless` 与 Input 的同名形态同用法（外层已给出边界的设置行、工具栏），保留悬停底色与键盘焦点框；列表同菜单，打开时聚焦当前项，上下键移动不循环，输入首字母跳转。
- **Slider**：轨道 4px，滑块 12px，悬停放大到 110%；禁用 40% 不透明。
- **ScrollArea**：覆盖式滚动条，指针进入且该方向溢出时出现，离开 600ms 后隐藏；滑块至少 18px。
- **Toast**：窗口顶部居中，宽 360px；普通 2.4 秒、带操作 6 秒；最多叠 3 条，悬停或键盘聚焦时展开成列表并暂停全部计时，移开后从剩余时间接着倒数；进场下移 8px 淡入 220ms，退场淡出缩到 96% 160ms。

减少动态效果由 token 统一处理（`--press-scale`、`--duration-move` 等归零或取 1），组件自己不判断。

## 提交前自检

基础红线由 `tests/ui-style-guard.test.ts` 自动守卫。存量写法（旧字号、手写焦点样式、20 及以上的 z-index 魔数、手写转圈、手写 tablist、裸 `<button>`）按文件计数，基线在 `tests/ui-style-baseline.json`，只减不增：某个文件的计数涨了直接失败并列出这个文件的全部命中；降了也失败，提醒用 `UPDATE_UI_STYLE_BASELINE=1` 重跑一次收紧基线，一起提交。新增的规则先按存量记进基线，清零后成为硬性禁止。手写的 `<summary>`（`hand-disclosure`）按存量记进基线，换成 `Disclosure` 后清零。裸 `<button>` 不追求清零，但只留「按钮」一节列出的三种交互面；比 24px 小的图标操作、芯片的移除键、步进键与说明键都有组件，不再算合理的手写。直接引入 `@radix-ui` 与在 `Button` / `IconButton` 的 `className` 里改尺寸都已清零、不许出现；在 `className` 里改外观（`button-appearance-override`）按存量记进基线，只减不增；转出的原语只许用在上面列出的特殊层，按文件计数只减不增。文件类型图标的品牌色（`lib/file-icon-metadata.ts`）不计入调色板刻度色。

1. 有没有新增 `text-[Npx]`、调色板刻度色或手写 `font-size`？新增的单词型字号、间距与阴影档位登记进 `extendTailwindMerge` 了吗？
2. 同一语义角色的字号与已有视图一致吗？
3. hover 与焦点用的是语义色与 `soft-ring` 吗？有没有硬环（`focus-visible:ring-2` / `ring-offset-*`），有没有给 hover 变色加过渡？
4. 新按钮用 `Button` 了吗？外观与尺寸只用 `variant`、`size` 选，`className` 里没写颜色、字号、圆角与高度吗？图标都来自 `@tabler/icons-react` 吗？
5. 改到设置页或某个业务模块时，对照了它自己的细则吗？浅色、深色都看过吗？

## 迁移进度

应用按四个阶段向设计系统靠拢：

1. **token 换值不换名**：应用引入 tokens.css，旧名保留为别名；焦点环工具类与默认字重同步替换。（已完成）
2. **基础组件内置交互**：Button 加按压与 loading，尺寸收成 24 / 28 / 32 / 36 / 40 五档；新增 Spinner、Badge、Skeleton、EmptyState、Tabs、SegmentedControl、Checkbox，并从插件 SDK 导出。（已完成，见下方「落地记录」）
3. **替换手写与守卫棘轮**：替换手写的 spinner、插件里的手写按钮、各自实现的 tablist 与焦点样式；`ui-style-guard` 改为按文件计数只减不增。（进行中：守卫已改成按文件计数；Switch、Input、Textarea、Field、Card、ListRow、Kbd、Progress、弹层组件与 Toast 已收进本包）
4. **清理**：组件级 token 移回组件旁，应用整份引入 theme.css；自选插件最后迁移。

应用的取值已全部来自 tokens.css。仍有两处与设计系统不一致：`--accent` 是应用的旧名，取不透明的 `--muted-hover` 而不是半透明状态层，因为有吸顶行靠它遮住下面滚动的内容；7 档语义字号还没在应用里登记。

**应用里仍在用的旧档位**：存量，不要新增，对应阶段删除。

- 字号：`text-3xs`（10px，设计系统最小档是 caption 11px）、`text-2xs`（11px）、`text-nav`（14 / 20px）、`text-composer`（13 / 18px）、`text-chat`（14px）、`text-chat-code`（12px），以及 Tailwind 默认的 `text-xs` / `text-sm` / `text-2xl` 等。第 3 阶段换成 caption / small / control / body / subtitle / title / headline 七档。
- 焦点环：侧栏导航行的 `focus-visible:ring-[3px] ring-sidebar-ring/25`，以及 `react-interactions.css`、`react-composer.css`、`markdown.css` 里手写的焦点样式，第 3 阶段换成统一焦点环。
- 层级：应用里其余 `z-[NN]` 魔数，第 3 阶段换成层级 token。

**待核对**：引入 tokens.css 后应用的 `--font-sans` / `--font-mono` 换成了设计系统的字体栈，根元素带上 `color-scheme`。macOS 已核对无变化；Windows 上西文与等宽字体的首选会变成 Segoe UI Variable Text 与 Cascadia Code，尚未实测。

### 落地记录

**第 2 阶段**：组件从 Storybook 搬进本包，应用、插件运行时与 Storybook 用同一份实现。

- 应用里的 Button、Skeleton 与 `cn()` 删掉，改用本包。按钮按原高度换到五档（原 44px 的换到 `xl` 40px），纯图标按钮换成 `IconButton`；没写外观的按钮原来默认是实底主色，迁移时显式写成 `primary`，所以观感不变。范围是应用与一方插件。
- 看得见的变化：
  - 按钮里的图标尺寸跟着新档位走（例如 40px 文字按钮的图标是 18px），调用方写在图标上的 `size-4` 被档位覆盖。
  - 按钮有了按压缩放与新的焦点框。
  - 应用的骨架从整块闪烁（pulse）换成光泽扫过（shimmer）。
  - 全应用的 `animate-spin` 从 1 秒一圈改成 0.8 秒，减少动态效果时 1.6 秒。
  - Badge 的呼吸圆点在减少动态效果时由全局样式隐藏。
- 新增 token `--duration-move`（同屏位移，220ms），减少动态效果时归零，Tabs 指示条与分段控件滑块直接跳到位。
- 插件 SDK 的 `@ftai/plugin-sdk/app` 新增 IconButton、Checkbox、SegmentedControl、Tabs 系列、Spinner、Skeleton、SkeletonText、Pending、Badge、CountBadge、EmptyState，插件文档同步。

**第 3 阶段（进行中）**：

- Storybook 里的 Switch、Input、Textarea、Field、Card 系列、ListRow、Kbd、Progress、ProgressRing 搬进本包，Storybook 与展板改从本包引入。应用原有的 Input、Textarea、Switch 删掉，应用、一方插件的调用点按原高度换到 Input 的三档（原 40px 与 36px 的换到 `lg`）。插件 SDK 新增 Field、Card 系列、ListRow、Kbd、Progress、ProgressRing。
- 看得见的变化：输入框与多行输入框换成新外观（卡片底色、hover 描边加深、强调色描边加柔光的焦点样式），默认高度从 40px 变成 32px；开关从 44×24 缩到 36×20，有了按下拉宽。
- `ui-style-guard` 改成按文件计数只减不增（见「提交前自检」）。
- 弹层组件（Dialog、Tooltip、Popover、DropdownMenu、ContextMenu、HoverCard）、Select、Slider、ScrollArea 与 Toast 搬进本包，应用里的同名组件、EscapeLayer、挂载点与对话框计数删掉。应用原有的通用修补成为本包的能力：挂载点 Provider、组件自带文字的 Provider、Esc 交还（标记属性从 `data-react-escape-*` 改名为 `data-escape-*`）、关闭动画期间菜单项不响应指针、打开中的对话框计数（只计数与订阅，新功能引导让位的判断留在应用）。
- 应用、一方插件与商业插件的调用点换成新 API：对话框标题与说明进 `title`、`description`，宽度按原 `max-w` 取最近的档，纯确认框换成 `ConfirmDialog`；提示换成 `content` 写法，快捷键经 `shortcut`（应用用 `useShortcutLabel` 取生效的组合键）；菜单项的图标、快捷键、危险色改用属性。应用内部的 `DropdownMenuShortcut` 与单选项的 `indicator`、`indicatorPosition` 删掉，单选一律左侧对勾。
- 补齐内容里的小控件：`IconButton` 加 `inline` 档（20px，点击区域由新工具类 `hit-area` 补到 24px），新增 `Chip`（附加在输入框上的对象，带移除键）、`NumberField`（带步进键、提交时校正的数字输入框）与 `InfoHint`（解释词或指标的「?」）；README「按钮」一节的合理手写只留三种交互面。`ComponentText` 加 `increment`、`decrement`（步进键的读屏名称）。Storybook 改在全局挂 `TooltipProvider`，与应用根部一致。
- 28px（`sm`）档的文字按钮与字段前后缀图标从 14px 改成 16px（用户定），与同档 IconButton 一致：13px 字配 16px 图标，12px 字配 14px；`sm` 档按钮的转圈随之从 12px 变 14px。
- `HoverCardTrigger` 放在菜单项上时只认焦点、不认指针进入：菜单里焦点跟着指针走，一次悬停会触发两次打开计时，其中一个撤不掉，划过菜单会叠出一串资料卡（模型菜单）。Storybook 的「菜单项上的资料卡」是复现与验收用例。
- 新增 `Disclosure`（折叠），替换应用与插件里 4 处手写的 `<details>`；`ui-style-guard` 新增 `hand-disclosure`，按文件计数只减不增。
- `Tabs` 加 `sm` 档（28px），`Select`、`FieldButton` 加无边框形态 `borderless`；字段前后缀图标的尺寸表（`FIELD_ICON`）与字段触发器样式都在 `lib/field-trigger.ts`，Input、Select、FieldButton 共用。
- 按钮外观收口：`ui-style-guard` 新增 `button-appearance-override`（`className` 里改颜色、字号字重、圆角、阴影、图标尺寸），存量记进基线只减不增。为此补了 `subtle` 变体、`FieldButton`、`ButtonGroup`（`Select` 的触发器外观与 `FieldButton` 共用 `lib/field-trigger.ts`），并定下：主操作只有 `primary` 一种颜色，按钮只有危险操作带颜色，按钮一律胶囊或正圆，引导卡片用普通弹层底色。
- 打开弹层的按钮（带 `aria-haspopup` 的下拉菜单、弹出层、对话框触发器）按下不再缩放，只深底色：弹层按触发器在屏幕上的矩形定位，触发器一缩放，刚弹出的菜单会跟着晃约 1.5px。由 `pressable` 统一排除，调用方不用改。
- 菜单项加 `description` 与多行形态 `multiline`；Input 加无边框形态 `borderless`，Input、Select 补齐 `xs`、`xl` 两档，与 Button 同名同高。应用里原来用类名模拟无边框的输入框（自动化编辑器的数字与日期、内置浏览器查找栏、改动面板的分支搜索、终端控制器）改用 `borderless`，配对对话框的输入框用 `xl`。应用的 `ShortcutHint` 删掉，页面内容里的快捷键提示改用 `Kbd`（Kbd 补上 Windows / Linux 的显示）；`--border-heavy` 并入 `--border-strong`。应用不再直接引入 `@radix-ui`：输入框工具栏的数据菜单与强度切换行换成本包的菜单项（勾选项新增 `box` 与部分选中），worktree 目标选择换成本包的 Popover，搜索面板、图片灯箱、新功能引导卡片与强度滑块改从本包取原语。
- 按钮尺寸返修：第 2 阶段按名义档位换档，`className` 里改尺寸的写法（`size="icon-sm" className="size-7"` 这类）在新组件上失效，按钮按名义档位变大。应用、一方插件与商业插件逐处按换档前实际渲染的高宽重新选档、删掉尺寸类：两档正中间的 30px、34px 取大一档（与第 2 阶段 34px 换 36px 一致），比 24px 还小的 13 处随后改用新补的 `IconButton inline`、`Chip`、`NumberField` 与 `InfoHint`（见上一条），分裂按钮的箭头段从 IconButton 换回 Button；`cn()` 登记控件高度与阴影档位，覆盖时后写的胜出；`ui-style-guard` 新增 `button-size-override`。
- 看得见的变化：
  - 对话框、菜单、弹出层、提示换成本包外观（圆角、阴影、内边距、动效），对话框宽度按档位变化（原默认 512px → 480px），底部按钮统一 `md` 档；纯确认框没有右上角关闭、点遮罩不关闭。
  - 提示从毛玻璃浅色换成反色小字，最宽从 384px 收到 240px；悬停卡片不再是毛玻璃。
  - 下拉菜单没写 `align` 的从居中改成左对齐。
  - 全局提示从同一时刻 1 条改成最多叠 3 条，宽度固定 360px（原来按内容撑宽）。
  - 安全审批的选项与输入框工具栏「预设」「权限」两个菜单用多行形态，长文字折行显示全，菜单固定 320px 宽；两个菜单改成单选项，对勾从行尾移到左侧。
  - Switch 关闭态轨道改用 `--border-control`，比原来深。
  - 滚动条 thumb 与画中画卡片描边从 `--border-heavy` 并入 `--border-strong`：浅色从前景 12% 加深到 18%，深色从白 16% 加深到 18%。
  - 页面内容里的快捷键提示（会话搜索框、内置浏览器新标签页）从灰底胶囊换成 Kbd 小方块，Windows / Linux 上显示 Ctrl 等英文词。
  - 演示文稿演讲者备注的多行输入框始终显示外框（原来没聚焦时没有边框），字号从 12px 改成 13px。
  - 提问卡片的手动输入一行高 4px，与带 xs 按钮的行一样高。
  - 输入框工具栏数据菜单的方框换成本包的复选框外观（16px、小控件描边），行内文字 13px；强度切换行文字 13px。
  - worktree 交接的目标选择弹层换成本包弹出层的外观（12px 圆角、浮层阴影、无描边），与触发按钮同宽。
  - 第 2 阶段变大的按钮回到原高度：设置页与插件设置里的行内按钮 36 → 32px（约 150 处），输入框发送与停止键、工具栏按钮 36 → 28px，能力中心的列表按钮 36 → 28 / 32px，产物工具栏有文字时 36 → 28px，自选的「加自选」按钮 32 → 24px。文字跟随新档位：设置页这批从 14px 变成 13px（换档前是 14px，32px 档是 13px），写了 `text-xs` 的照旧；28px 档的文字按钮图标是 14px（原来 16px），输入框工具栏保留 16px。
  - 链接按钮贴着文字排版：本包给链接按钮去掉档位高度的写法此前没生效（档位高度胜出），`cn()` 登记控件高度后生效，链接按钮的高度随文字。
  - 内容里的小控件换成新补的组件：
    - 输入框草稿里的引用、选区、批注统一成 28px 的 `Chip`：引用 pill 从 20px 变成 28px，数量芯片去掉描边与阴影，× 从悬停才出现改成常驻；目标胶囊同样换成 `Chip`，文字从 13px 变成 12px。芯片本体可以 Tab 聚焦（看详情或提示），用键盘删除后焦点回到输入框。
    - 自动化编辑器的两个数字框换成 `NumberField`：有了步进键，宽度从 64px 变成 80px，清空后回到原值（原来回落成 30）；worktree 保留数的步进键悬停换成本包样式。
    - 自选简介的展开键从 18px 变成 20px，文件选区的删除键从 16px 变成 20px；小窗窄卡片的控制键与相关股票的图标键，图标从 12px 变成 14px。
    - K 线指标说明键换成 `InfoHint`：填满 12px 的「?」圆圈，悬停时文字变深，不再加底色。

**随下一次契约 major 发布的不兼容修改**：下面这些修改与上面新增的 SDK 组件随下一次契约 major 一起发布，届时写进发布说明与插件文档的版本兼容性：

- `Button` 的 `size` 从 11 档收成 `xs` 24 / `sm` 28 / `md` 32 / `lg` 36 / `xl` 40px。`default`、`2xs`、`3xs` 删除；`xs`、`sm`、`lg` 保留名字但改了含义（原来分别是 32、36、44px）；按旧名写的按钮会丢掉高度。
- `icon`、`icon-sm`、`icon-lg`、`icon-xs`、`icon-2xs` 删除，纯图标按钮改用 `IconButton`（`label` 必填，图标经 `icon` 传入）。
- `variant` 的 `default` 删除，没有别名：原来的 `default` 写作 `primary`；不写 `variant` 时从实底主色改成 `secondary`。
- 按钮的默认尺寸从 40px 改成 32px（`md`）。
- 传了 `loading` 的按钮内容包在一层 `span` 里，写在按钮上的 `[&>svg]` 之类的子元素选择器对它不再生效；不传 `loading` 时结构不变。
- `Switch` 的 `onCheckedChange(value)` 删除，改用原生 `onChange(event)`（读 `event.currentTarget.checked`）；`checked` 不再必填。组件从 `<button>` 换成 `<label>` 里的原生复选框：`ref` 指向 `input`，`className` 落在外层 `label` 上。
- `Input` 的 `className` 落在外壳 `div` 上，其余属性与 `ref` 仍给内部的 `input`；写在 `className` 里针对输入框本身的类（如内边距、`placeholder:` 变体）不再作用到 `input`。默认高度从 40px 改成 32px；原生的 `size` 属性被高度档位（`xs`、`sm`、`md`、`lg`、`xl`）占用，原生 `prefix` 属性被前缀插槽占用。新增无边框形态 `borderless`。
- `Textarea` 没有了 `min-h-20`，默认高度由 `rows`（默认 3）决定。
- `DialogContent` 的 `title` 必填，`DialogHeader`、`DialogTitle`、`DialogDescription` 删除，标题与说明经 `title`、`description` 传入；`hideClose` 换成 `showClose`（默认 true）。内容区不再有内边距与网格，正文放新增的 `DialogBody`；宽度经 `size` 取三档，默认从 512px 改成 480px。新增 `ConfirmDialog`。
- `Tooltip` 改成 `content`（及 `shortcut`、`side`、`align`、`open`、`onOpenChange`）加单个触发元素，`TooltipTrigger`、`TooltipContent` 删除。
- 菜单项新增 `icon`、`shortcut`、`description`、`multiline`、`destructive`、`inset`（勾选项与单选项同样可以带 `icon`、`description`、`multiline`、`destructive`；勾选项的 `checked` 可取 `'indeterminate'`，另有 `box`），文字包在一层截断的 `span` 里，不加 `multiline` 时不再折行；`DropdownMenuContent` 默认 `align` 从 `center` 改成 `start`，`sideOffset` 从 4 改成 6。新增 `DropdownMenuCheckboxItem`、`DropdownMenuLabel`。
- `PopoverContent` 默认宽 320px、内边距 12px，`sideOffset` 默认从 8 改成 6。
- `useShellNotice` 的提示从同一时刻 1 条改成最多叠 3 条；`page` 不再按内容撑宽，只把提示区下移到顶栏下方。
