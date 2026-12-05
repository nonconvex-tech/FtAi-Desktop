# @ftai/design-system

FtAi Desktop 的设计系统，也是 UI 规范的唯一真源：token、Tailwind v4 预设、内置交互的基础组件，以及下面这些跨组件的通用规则。应用（`packages/client/app`）与一方插件的界面都按这里写；基础规范与组件用法看 Storybook（`apps/design-system`）。

| 文件 | 内容 |
|---|---|
| `src/tokens.css` | 全部 token：原子层、语义层（每个主题作用域上重新声明）、字体、圆角、层级、动效。纯 CSS 自定义属性 |
| `src/strict.css` | 清空 Tailwind 默认的调色板、字号、圆角、阴影、缓动与动画，只留透明、currentColor、黑、白 |
| `src/extend.css` | 把 token 登记成 Tailwind 档位（`@theme inline`），焦点、按压等工具类，动画，减少动态效果时的处理；`@source` 扫描本包的组件 |
| `src/theme.css` | 完整预设：tokens.css、strict.css、extend.css，加深色变体与基础样式 |
| `src/index.ts` | 基础组件与 `cn()`：Button、IconButton、Spinner、Badge、CountBadge、Skeleton、SkeletonText、Pending、EmptyState、Tabs 系列、SegmentedControl、Checkbox（源码在 `src/components/`、`src/lib/`） |

## 谁在用

- **应用**：`packages/client/app/src/client/styles/index.css` 引入 `tokens.css` 与 `extend.css`。应用还在用 Tailwind 默认的调色板、字号与圆角档，所以不引入清空默认值的 `strict.css`。应用自己的旧名（`--accent`、`--secondary`、`--sidebar-row-fill`、`--app-motion-*` 等）在那里做别名，组件级 token 也留在那里。组件与 `cn()` 从 `@ftai/design-system` 引入，应用里不再有第二份 Button、Skeleton 或 `cn`。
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
- **自定义字号与 `cn()`**：应用在 `@theme inline` 里登记的单词型字号（`text-nav`、`text-composer`、`text-chat`、`text-chat-code`）tailwind-merge 读不到，会被当成文字颜色，和 `text-muted-foreground` 合并时被删掉、静默回落到继承字号。新增这类字号必须同步登记到 `src/lib/cn.ts` 的 `extendTailwindMerge`（`tests/ui-style-guard.test.ts` 会核对）。不新增 `text-[Npx]`，也不在 `<style>` 里手写 `font-size`。
- **已知特例（不要仿照）**：`capabilities/plugin-glyph.ts` 按插件名取色的六色装饰调色板；`NoticeToast.tsx` 普通成功提示的 `emerald-*` 底色。

## 图标

- 只用 `@tabler/icons-react`，lucide 已移除，不再引入。默认 `stroke` 2、viewBox 24，16px（`size-4`）折算线宽约 1.33px 为全局基准；要同粗时才调线宽。
- 实心或选中态用 Tabler 的 `*Filled` 组件（`IconPinnedFilled`、`IconPlayerStopFilled` 等），不给线框图标加 `fill` 伪造。Tabler 的 `*Filled` 在实际尺寸确实失真时才自建，用 `createReactComponent` 从同名图标改出，并在文件注释里写明（目前只有一级图标栏首页的 `IconHomeDoorFilled`）。
- 装饰图标加 `aria-hidden="true"`；靠图标表意的控件在控件上给 `aria-label`，纯图标按钮另配 Tooltip。
- 三级图标按钮不用半透明的 `--icon-tertiary`（多段 path 交叠处会发深），用不透明前景色加整枚 svg 的 `opacity: var(--icon-tertiary-opacity)`；`.app-shell-rail-button`、`.page-toolbar-button`、`.icon-button-tertiary` 已内置。
- 重试、刷新、重新加载用 `IconRefresh`；恢复默认、撤销、丢弃改动用 `IconArrowBackUp`（不用 `IconRotate`）。
- 同名陷阱：置顶用 `IconPinned`（不是 `IconPin`）；调节滑杆用 `IconAdjustmentsHorizontal`（不是 `IconSettings2`）；左右切换用 `IconArrowsLeftRight`（不是 `IconArrowLeftRight`）；圆内上箭头用 `IconCircleArrowUp`（不是 `IconArrowUpCircle`）。
- 手写的 SVG 字符串（`lib/file-icon-html.ts`、`lib/markdown-links.ts`、`MarkdownView`）照抄 Tabler 源 SVG 的几何，去掉不可见的 `M0 0h24v24H0z` 路径，不自绘。

## 滚动条

全局规则在应用 `index.css` 的 `@layer base`，覆盖应用内所有滚动区（含插件界面）；内置浏览器与 MCP App 是独立文档，不受影响。

- 默认看不见：静止时透明，指针进入该区域才显出 thumb（`scrollbar-width: thin`），容器不用加类。
- thumb 一律 `--border-heavy`（浅色前景 12%、深色白 16%），轨道透明，悬停或拖动时不加深。自绘滚动条、公共 `ScrollArea`、`.scrollbar-visible` 与插件里常显的滚动条共用它；终端沿用 `--terminal-scrollbar*`。
- 单轴滚动只用 `overflow-y-auto` / `overflow-x-auto`，另一轴由全局规则抑制；CSS 里写 `overflow-y: auto` 时同步写 `overflow-x: hidden`（横向同理），不滚动那一轴的内容自己换行或截断。
- 例外：完全不画滚动条用 `.scrollbar-none`（只给已有其他溢出提示的窄容器）；浮在内容上的覆盖式滚动条用公共 `ScrollArea`；要常显 thumb 的小滚动区加 `.scrollbar-visible`。
- 不手写 `::-webkit-scrollbar`：设了 `scrollbar-color` / `scrollbar-width` 后 Chromium 会忽略它，唯一例外是 `.scrollbar-visible` 内部。

## 按钮

- 能用 `Button` 就不手写 `<button>`；纯图标按钮用 `IconButton`（正圆，`label` 必填并另配 Tooltip）。合理的手写：整行点击的折叠触发器、面包屑 tab、消息气泡上 20px 的悬停微钮（`size-5 rounded-full`）、截图投放方块。分段控件与内容区标签页用 `SegmentedControl`、`Tabs`。
- 外观：`primary`、`secondary`、`outline`、`ghost`、`destructive`、`destructive-ghost`、`link`。一组操作里只放一个 `primary`，其余显式写出；不写时是 `secondary`。
- 尺寸：`xs` 24 / `sm` 28 / `md` 32 / `lg` 36 / `xl` 40px，同一行的控件用同一档。按钮里的图标尺寸随档位，不另写。
- 异步操作传 `loading`，有异步状态的按钮始终传（空闲时 `false`）：传了才有保留宽度的内容层，不传时图标与文字直接是按钮的子元素，调用方的 flex 类与 `> svg` 选择器照常生效。
- 分裂按钮（「主操作 + 下拉箭头」）由两个 `Button` 组合：主操作保持 28px 高，箭头段宽 20px；主操作去右圆角、箭头段去左圆角并加描边；两段各有可访问名称与独立焦点。

## 弹窗、菜单与 Tooltip

- 确认框与单值输入框用公共 `Dialog` 组合，不自制遮罩：标准确认框 `max-w-md`，取消用 `ghost`，确认按动作选 `primary` / `destructive`；单值输入打开时聚焦并全选，空值提交就地提示。
- Dialog 必须有标题；缺省关闭按钮的文案用核心文案 `common.close`；遮罩用 `--dialog-overlay`；长内容在距视口上下各 1rem 内滚动；触发器用 `asChild` 保留单个原生可聚焦控件；减少动态效果时关掉动画。
- Tooltip 一律用 `ui/tooltip`，不用原生 `title`（长文本截断后看全名的辅助场景除外）。全局 400ms 悬停延迟、相邻目标零延迟；只在键盘焦点时由焦点打开；鼠标关掉弹窗后的焦点恢复不误弹；关闭时立即卸载、不播退场动画。
- 下拉一律用 `ui/dropdown-menu` / `ui/select`，不自制浮层（文本选中浮层与小窗指数选择除外）。同一对象同时有右键菜单与「更多」菜单时，右键直接打开同一个 `DropdownMenu`，内容、动画与定位都复用。
- 菜单、子菜单、右键菜单与 Select 的内容高度上限取 288px（`max-h-72`）与弹出方向可用高度中较小的一个，超出只在弹层内滚动并加 `overscroll-contain`。带搜索框或固定标题的复杂菜单用纵向 `flex` 外壳，选项区 `min-h-0 flex-1 overflow-y-auto`。滚动的子菜单后面透出高对比内容时，用 `var(--popover)` 实色并关掉 `backdrop-filter`。
- 菜单项行高：单行用默认 `py-1.5` 或更紧的 `py-1`，双行（标题 + 描述）用 `py-1.5 gap-0.5`，不加大到 `py-2`。
- `Dialog`、`Sheet`、`DropdownMenu`（含子菜单）、`ContextMenu` 的内容容器，以及 `ScrollArea` 视口与页面级滚动容器加 `outline-none`，只去掉容器自身获焦时的浏览器默认外框，内部控件保留各自的焦点提示，不取消焦点约束与关闭后的焦点恢复。下拉菜单用鼠标关闭时归还焦点但不显焦点框（`focusVisible: false`），用键盘关闭时保留；关闭动画期间菜单项不响应指针。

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

- 应用的全局提示走 `components/react/NoticeToast.tsx`（经 `application.foundation.notices` 触发），门户到 `document.body`。现在同一作用域同一时刻只展示一条，后到的替换前一条并清理旧计时器；设计系统的目标是最多叠 3 条，换成 Toast 组件后以 Storybook 为准。
- 带撤销、跳转等操作的提示用 `popover` 实色底、语义描边与 `rounded-full`，右侧给 24px 关闭按钮；操作写成正文里的内联文字按钮，不扩成按钮组或确认框。操作回调失败另发一条错误提示。
- 含可点击词的句子用 Intlify 的 `messages.renderParts` 拼装，不按中文语序手拼字符串，也不渲染 HTML。
- 时长：普通提示 2.4 秒，带操作 6 秒；点了操作或关闭后立即消失。错误提示 `border-destructive/30 bg-popover text-destructive`。层级盖过模态（现为 `z-[120]`，对应 `--z-toast`）。

## 组件默认值

组件自带、影响用户可见结果的默认值（Wiki `设计/目标设计系统.md` 的「组件默认值」与此一致）：

- **Button**：默认 `secondary`、`md`（32px）。悬停瞬时变色；按下底色深一档并缩到 0.97（`--press-scale`，`IconButton` 是 0.92 的 `--press-scale-icon`），按下 60ms、松开 160ms 弹簧回弹；禁用时 40% 不透明。`loading` 立即拦截点击并保留焦点，300ms 后显示 spinner，至少停留 400ms，文字淡出但宽度不变。`IconButton` 默认 `ghost`。
- **Spinner**：0.8 秒一圈，减少动态效果时放慢到 1.6 秒；默认 16px。
- **Skeleton**：光泽 1.6 秒扫过一轮，减少动态效果时是静止的底色；`SkeletonText` 默认 3 行，末行 60% 宽。`Pending` 与按钮同一节奏：300ms 内到达不显示骨架，显示后至少 400ms。
- **Badge**：8% 语义色浅底加加深一档的同色文字（`--*-strong`，`primary` 用 `--link-strong`），两种主题下放在页面底、侧栏、卡片上文字对浅底都 ≥ 4.5:1；`dot="pulse"` 的外圈 1 秒呼吸一次，减少动态效果时隐藏。`CountBadge` 超过 99 显示「99+」，为 0 时照常显示。
- **EmptyState**：出现时淡入 220ms，不位移；`compact` 用于窄面板。
- **Tabs**：Tab 键只停在选中的标签，方向键切换即选中，跳过禁用项；指示条 220ms 滑到新标签（`--duration-move`，减少动态效果时直接跳到位）；面板切换淡入。
- **SegmentedControl**：默认 `md`（32px），另有 `sm`（28px）；滑块 220ms 滑到选中项，减少动态效果时直接跳到位。滑块与轨道的对比不到 3:1，不另加描边：选中项还靠文字颜色（正文色对次级文字色）区分。
- **Checkbox**：未选时的外框用 `--border-control`（小控件描边，对底色 ≥ 3:1，hover 加深到 `--border-control-hover`）；勾选时对勾 160ms 描画出现，取消时 100ms 淡出；`indeterminate` 显示横线。

减少动态效果由 token 统一处理（`--press-scale`、`--duration-move` 等归零或取 1），组件自己不判断。

## 提交前自检

基础红线由 `tests/ui-style-guard.test.ts` 自动守卫。

1. 有没有新增 `text-[Npx]`、调色板刻度色或手写 `font-size`？新增的单词型字号登记进 `extendTailwindMerge` 了吗？
2. 同一语义角色的字号与已有视图一致吗？
3. hover 与焦点用的是语义色与 `soft-ring` 吗？有没有硬环（`focus-visible:ring-2` / `ring-offset-*`），有没有给 hover 变色加过渡？
4. 新按钮用 `Button` 了吗？图标都来自 `@tabler/icons-react` 吗？
5. 改到设置页或某个业务模块时，对照了它自己的细则吗？浅色、深色都看过吗？

## 迁移进度

应用按四个阶段向设计系统靠拢：

1. **token 换值不换名**：应用引入 tokens.css，旧名保留为别名；焦点环工具类与默认字重同步替换。（已完成）
2. **基础组件内置交互**：Button 加按压与 loading，尺寸收成 24 / 28 / 32 / 36 / 40 五档；新增 Spinner、Badge、Skeleton、EmptyState、Tabs、SegmentedControl、Checkbox，并从插件 SDK 导出。（已完成，见下方「落地记录」）
3. **替换手写与守卫棘轮**：替换手写的 spinner、插件里的手写按钮、各自实现的 tablist 与焦点样式；`ui-style-guard` 改为按文件计数只减不增。
4. **清理**：组件级 token 移回组件旁，应用整份引入 theme.css；自选插件最后迁移。

应用的取值已全部来自 tokens.css。仍有两处与设计系统不一致：`--accent` 是应用的旧名，取不透明的 `--muted-hover` 而不是半透明状态层，因为有吸顶行靠它遮住下面滚动的内容；7 档语义字号还没在应用里登记。

**应用里仍在用的旧档位**：存量，不要新增，对应阶段删除。

- 字号：`text-3xs`（10px，设计系统最小档是 caption 11px）、`text-2xs`（11px）、`text-nav`（14 / 20px）、`text-composer`（13 / 18px）、`text-chat`（14px）、`text-chat-code`（12px），以及 Tailwind 默认的 `text-xs` / `text-sm` / `text-2xl` 等。第 3 阶段换成 caption / small / control / body / subtitle / title / headline 七档。
- 焦点环：侧栏导航行的 `focus-visible:ring-[3px] ring-sidebar-ring/25`，以及 `react-interactions.css`、`react-composer.css`、`markdown.css` 里手写的焦点样式，第 3 阶段换成统一焦点环。
- 层级：`NoticeToast` 的 `z-[120]`，第 3 阶段换成 `--z-toast`。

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

**随下一次契约 major 发布的不兼容修改**：下面这些修改与上面新增的 SDK 组件随下一次契约 major 一起发布，届时写进发布说明与插件文档的版本兼容性：

- `Button` 的 `size` 从 11 档收成 `xs` 24 / `sm` 28 / `md` 32 / `lg` 36 / `xl` 40px。`default`、`2xs`、`3xs` 删除；`xs`、`sm`、`lg` 保留名字但改了含义（原来分别是 32、36、44px）；按旧名写的按钮会丢掉高度。
- `icon`、`icon-sm`、`icon-lg`、`icon-xs`、`icon-2xs` 删除，纯图标按钮改用 `IconButton`（`label` 必填，图标经 `icon` 传入）。
- `variant` 的 `default` 删除，没有别名：原来的 `default` 写作 `primary`；不写 `variant` 时从实底主色改成 `secondary`。
- 按钮的默认尺寸从 40px 改成 32px（`md`）。
- 传了 `loading` 的按钮内容包在一层 `span` 里，写在按钮上的 `[&>svg]` 之类的子元素选择器对它不再生效；不传 `loading` 时结构不变。
