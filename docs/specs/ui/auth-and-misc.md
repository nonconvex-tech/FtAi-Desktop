# 登录引导、提示横幅与专用弹窗规范

> 所属规范：[UI 风格规范](../UI-STYLE-GUIDE.md)。覆盖独立窗口登录/引导/授权屏、新功能引导、反馈弹窗、主内容区横幅与运营入口/配对验证码特例。

### 外部登录小窗

- 登录小窗使用本地 wrapper 承载外部页面，wrapper 四周统一 `p-3`（12px），iframe 使用 `rounded-surface`，保持平铺且不额外加阴影。
- iframe 在窗口生命周期内必须保持单一稳定节点；主题切换只通过 `postMessage` 同步，不得修改 `src`、`key` 或通过条件卸载重建。
- 小窗口统一复用 `WindowPage`：窄标题栏透明，高度 32px，不画分隔线，整页可拖拽；有返回操作时经 `back` 给出，使用 `Button size="icon-xs"`，固定在 `left: 90px; top: 8px`，与主窗口红绿灯中心一致。不得再根据运行时红绿灯几何单独推导小窗口按钮位置。

### 引导页与启动屏

引导页（`auth/AccountGate.tsx` 的 `onboarding` 视图）是产品的第一屏，只承担「这是什么应用」和「登录」两件事，布局按 macOS 应用欢迎屏的三层层级组织，不放特性列表或多个操作。

- 层级固定为「品牌标记 → 产品名 → 一句话说明」：标记使用 `packages/client/app/src/client/assets/ftai-mark.svg`（纯标记，无文字，两个主题同色，不随主题切换），尺寸 `size-20`（80px，约占 400px 窗宽 20%），像 app 图标一样独立成焦点；产品名走页面主标题档 `text-2xl font-semibold tracking-tight`；说明使用 `text-sm text-muted-foreground`，不加字重和 `tracking-wide`。
- 不要在这一屏使用字标（`ftai-logo.svg`）：字标已含产品名，与主标题并列会让「FtAi」出现两次。字标用于选择主体屏，那里标题是操作性文案，不与品牌名重复。
- 垂直节奏：标记与文字组之间 `gap-14`（56px）——大间距是标记能否读成独立图标的关键，缩到 `gap-4` 会退回「字标 + 副标题」的观感；产品名与说明之间 `gap-2`。内容组 `justify-center` 再加 `pt-14`，让视觉重心落在几何中心略下方，与贴底按钮之间保持约窗口高度 20% 的空白。
- 主操作使用 `Button size="lg"` 全宽贴底，水平 inset 与内容区统一为 `px-12`（400px 窗口下按钮占宽约 76%），底部 `pb-12`。窗口高度固定，容器用 `h-screen` 而非 `min-h-screen`，启动屏不产生滚动。
- 登录失败提示（超时、验证失败等）放在贴底按钮**上方**，与按钮同处 `px-12 pb-12` 容器内并以 `gap-3` 分隔，形式复用登录页的行内错误：`text-xs text-destructive` + 12px `IconAlertCircle`（`mt-0.5 size-3.5 shrink-0`）。不要放进上方的三层内容组——那里的大间距是标记读成独立图标的前提，插入一条会随状态出现/消失的文案会让整个骨架跳动。

### 登录后补充授权屏

托管模型扩展（一方插件经内部入口 `registerManagedModelExtension` 登记）提供 `PostAuthGate` 时，登录后由扩展判断这个账号还要不要补充授权：要的话先进这一屏（`auth/AccountGate.tsx` 的 `ExtensionAuthorization`），完成后才进入应用。

- 应用只给小窗口外壳 `WindowPage` 与三项入口：继续进入应用（`onContinue`）、退出登录（`onSignOut`）、企业 SSO 的状态与操作（`sso`）。页面内容由扩展自己画，遵循本文与 [UI 风格规范](../UI-STYLE-GUIDE.md)。
- 扩展晚于登录才就绪时，已在主界面也会补进这一屏；扩展撤销或对当前账号不再适用时，放行回主界面。

### 反馈弹窗截图区

- 问题反馈弹窗的截图区不画外框，缩略图与「添加图片」方块直接以 `flex flex-wrap gap-2` 平铺；拖入文件时由「添加图片」方块变为 `border-primary bg-accent/40` 表达可释放。缩略图沿用纯图片附件的 `size-20` 正方形，`rounded-md border border-border/70 object-cover`。
- 弹窗内所有「（必填）」「（可选）」「（必选）」类限定词都不并入标题正文，而是紧随标题的 `ml-1 text-xs font-normal text-muted-foreground` 小字后缀，i18n 里单独成键（`*Suffix`）。
- 「添加图片」是与缩略图同尺寸的 `size-20` 虚线方块（图标 `size-4` + `text-xs` 文案），达到上限后整块消失而不是置灰；缩略图右上角的移除按钮沿用消息气泡 20px 微钮规则（`size-5 rounded-full`，`bg-background` 加 `--surface-card-shadow`）。这两处是允许手写 `<button>` 的特例，因为 Button 的胶囊外形与方块投放区不匹配。
- 弹窗打开期间在任意位置粘贴图片都会加入截图区（监听 `document` 的 `paste`，只在剪贴板含图片时拦截默认行为），与拖入、点选走同一条校验链路。
- 数量与单张大小上限在选择时即校验并用页内 `NoticeToast` 报错，不等到上传阶段；限制说明放在投放区下方的 `text-xs text-muted-foreground/70` hint，并注明支持拖入与粘贴。
- 提交成功后弹窗不立即关闭，主体替换为居中的 `IconCircleCheck size-8 text-success` + `text-sm font-medium` 标题 + `text-xs text-muted-foreground` 说明，底部只保留一个「完成」主按钮。

### 新功能引导

升级后指着新入口的小卡片（`components/react/feature-tips/`，时机与排队见 `docs/features/feature-tips.md`）。它要从界面里跳出来，是唯一用主色作底的浮层：

- 卡片 `.feature-tip-card`：`--primary` 底、`--primary-foreground` 字、`--popover-shadow`，`rounded-surface`、`p-4`、宽 `w-64`，带同色箭头（14×7），默认在锚点右侧、间距 10px。不放图标、标签或插图，只有标题、说明与两个按钮。
- 文字：标题 `text-sm font-semibold`，说明 `text-xs leading-5`、前景色 85% 不透明。
- 按钮都用 `xs` 档、靠右：主操作是白底主色字的实心胶囊（`bg-primary-foreground text-primary`，不带投影）；「知道了」是 ghost，字为前景色 90%，悬停垫一层 15% 的前景色。
- 锚点：被指着的元素加 `data-feature-tip-active`，图标转主色、垫 12% 的主色底，内圈一道 1.5px 主色描边呼吸（`feature-tip-pulse`）；减少动态效果时描边静止。光圈画在按钮里面，因为导航栏入口列横向裁切，向外扩的光圈左右会被切掉。新的入口要当锚点，只需带上 `data-feature-tip="<名字>"`。
- 行为：不加遮罩、不抢焦点，点卡片外面不关，只有按钮与 Esc 关闭。

### 主内容区横幅

主内容区顶部（`AppShell` 里工作区网格之上）的一条信息带，承载需要用户知道、又不该打断操作的全局状态（旧版数据导入的进度与结果、迁移提示、公告等）。核心横幅统一复用 `components/react/ui/WorkspaceBanner.tsx`。

- 几何：`flex shrink-0 items-start gap-2 border-b border-border/60 px-4 py-2 text-sm leading-5 text-foreground`；左侧 `size-4 shrink-0` 状态图标以 `mt-0.5` 与首行居中对齐，正文 `min-w-0 flex-1 break-words [overflow-wrap:anywhere]` **自然换行展示完整文案**，不做单行 `truncate` 截断，也不依赖浏览器原生 `title` 气泡兜底预览；正文文本带 `text-selectable` 便于用户选中复制其中名称。
- 状态只用图标颜色区分，横幅本身**不加底色**（页面底色加底部细线）：浅色语义底色铺满整行会在白色页面上发灰发脏。普通信息提示用 `IconInfoCircle text-muted-foreground`，进行中用 `IconLoader2 animate-spin` 且图标与正文都是 `text-muted-foreground`；完成 `IconCircleCheck text-success`，需要处理 `IconAlertTriangle text-warning`，正文 `text-foreground`。不写调色板色。（公告插件的横幅另有按严重程度的底色，是它自己的规则。）
- 跳转详情是紧随正文末尾自然排布的文字链接（`Button variant="link" size="xs"` + `ms-2 h-auto px-0 align-baseline text-sm leading-5`），不用描边胶囊按钮；关闭用 `Button size="icon-2xs" variant="ghost"` 加 `icon-button-tertiary -my-0.5 shrink-0` 靠右并与首行居中对齐，配 `aria-label` 与 tooltip；横幅本身写明 `text-foreground`，不靠继承（继承来的颜色在深色主题下可能不对）。进行中的横幅不放操作。
- 结果类的横幅一直留着，直到用户点关闭；关掉后同样的结果不再出现，由各自的状态决定，横幅组件只负责显示。
- 整条 `role="status"` 并给 `aria-label`。多条同时出现时纵向堆叠，核心的（导入）在功能横幅之前。

### 已安排任务编辑器（标签轨道单例例外）

- 已安排任务编辑器是右栏标签轨道的单例例外：活动时标题栏左侧保持空白，不显示「创建任务 / 任务详情」标签、新增标签入口或持久状态徽章；新建与编辑已有任务均保持一致。标题栏宿主必须继续挂载，以保留未保存草稿确认框；完整视图和关闭按钮仍由共享右栏基建提供。Run 状态只留在表单操作区：任务所在的聊天正在跑时显示 `success` 的「运行中」并使用旋转图标（列表行同样的徽标跟在标题后）。
- 聊天选择使用现有 Radix 搜索菜单：触发器展示当前值，菜单首行搜索，当前选择与最近/搜索结果分组；键盘下键从搜索框进入结果、Escape 关闭，选择后恢复触发器焦点，不新增浮层依赖。模型按提供方分组、显示原模型图标；星期多选使用同一菜单的 checkbox item，不在窄行平铺七个选项。历史按宿主游标展开，每页五条；读取失败就地重试，重新读取任务须先保护未保存草稿。

### 专用控件特例（配对验证码、激励入口与配额进度条）

- **逐位核对验证码**（远程控制的设备配对）：说明文字之下一块 `rounded-md bg-muted py-3` 居中区域，`font-mono text-2xl font-semibold tabular-nums tracking-widest`，每 3 位以空格分组。这是 `text-2xl` 在页面主标题之外唯一的用途：核对时必须一眼看清每一位，不要缩到正文档位。插件经 SDK 的 `Dialog` 组合这种确认框，关闭弹窗按拒绝处理。桌面端连远程设备时显示验证码的对话框用同一块区域（最小高度 `min-h-14`），连接中、失败原因与「重试」也放在这块区域里，换状态时对话框不跳动；关掉它只是收起，不拒绝配对。
- **运营 / 激励类入口按钮**（如「领取激励」）：用 `size="xs"` 的 `outline` 档，叠 `border-warning/40 bg-warning/10 text-warning hover:bg-warning/20` 暖色做唯一对比色，右上角挂 `size-2` 的 `animate-ping` 角标提示可领取；同一页面只允许一个这样的暖色入口，不与主操作 `primary` 抢戏。
- **额度 / 配额进度条**（如激励的周上限占比）：轨道 `h-1.5 w-full rounded-full bg-muted`，填充 `h-full rounded-full bg-primary`，宽度用内联 `width` 百分比驱动并保留 `transition-[width]`（数值驱动的运动允许过渡）；容器带 `role="progressbar"` 与 `aria-valuenow/min/max`。信息型弹窗内的分区卡用 `rounded-md border border-border/60 bg-muted/30`，分区标题 `text-sm font-semibold`，不套 `.surface-card`。
