# 内置浏览器、地址栏与画中画规范

> 所属规范：[UI 风格规范](../UI-STYLE-GUIDE.md)。覆盖 Combobox、地址栏补全、右栏新标签页、Agent 光标/光晕与画中画。

### 组合框（Combobox）

- 搜索型组合框在 React 中使用原生 `role="combobox"` 输入框配独立候选 `role="listbox"` 浮层（如 `panels/BrowserAddress.tsx`，以及用 `useComboboxHighlight` 的 `panels/Worktrees.tsx`），不引入新的第三方浮层依赖；触发器、输入和结果项都必须保留原生组合框语义（`aria-expanded`、`aria-controls`、`aria-activedescendant`）。
- 下拉内容使用不透明 `popover` 表面、`rounded-md`、语义边框和 `--popover-shadow`，宽度优先跟随触发器，结果区内部滚动。
- 输入与结果项的聚焦态统一使用 `soft-ring` / `soft-ring-active`；高亮项使用 `bg-accent`，不写硬 `ring-*` 或调色板字面量。
- 基础键盘行为（上下移动、Enter 选择、Escape 关闭）由组合框状态统一管理；自定义操作按钮必须位于结果项的独立操作区，保留结果项的 `role="option"` 和可访问名称，不得抢走组合框焦点。
- 加载、空结果和失败状态放在组合框结果区并用 `aria-live` 通知；查询变化应取消旧请求，旧响应不得覆盖新查询。

#### 浏览器地址栏补全

- 地址栏沿用紧凑面板 `h-7 text-xs`；未编辑时居中展示主机，聚焦后展开完整 URL 并全选。补全使用原生输入选区，只选中新增后缀；粘贴、中间编辑与删除操作不得自动补全。
- **中文输入法组合期照常查询并补全**：预编辑串每次变化都按「组合前前缀 + 折叠空格后的预编辑串」查询（Apple 拼音把 `ftai` 显示成 `f tai`），展开建议且首行为补全地址；输入框保留原样的预编辑串，补全后缀接在其后并处于原生选区。上屏（回车、Shift、空格/数字选词）按普通键入处理，能匹配就保留补全；Esc 撤回或拼音删光等同删除，回到组合前的前缀且不补全。组合前光标在中间时只出建议不补全；组合期的 Enter 只归输入法，不得导航。
  - 组合期的后缀必须用编辑命令（`execCommand`）摘挂：每次输入法更新预编辑串前在 `beforeinput` 摘掉、补全到达后插回，删完还要把选区还原成组合区间。改写 `value` 或 `setRangeText` 会断开 Blink 的组合区间，预编辑串随之错位（实测 `f ttai.chat/`），Apple 拼音真机同样复现；不还原选区则预编辑串会插到后缀的位置。实现集中在 `packages/client/app/src/client/lib/browser/input-suffix.ts`。
  - 自己的编辑命令会派发 `input`，其中删除那次延后到输入法更新之后才到且 `isComposing` 为 false，必须识别并忽略，否则会被当成用户退格压制补全；组合期 `display` 必须始终与 DOM 值一致，否则渲染会改写 `value` 打断组合。
  - 不使用 Chrome `LocationBarView::SetImeInlineAutocompletion` 那种把后缀另画在文本之后的做法：那截不在值里，选不中、复制不走。上屏后撤销会经过带后缀的中间态，属已接受的表现。
- 新建空白标签（展开空面板、加号、加号右键菜单、Cmd/Ctrl+T）只把真实焦点交给地址栏，保留左对齐 placeholder，不自动展开建议；空白页失焦后主动重新聚焦、输入或按方向键时才请求建议。加号右键菜单通过关闭生命周期交接焦点，不得在菜单尚未释放焦点时抢焦点。
- 主动聚焦触发的最近记录查询立即发起，本地结果就绪后一次性展开浮层，不先展示短暂的加载或空状态；真实空结果在查询结束后展示。Escape、失焦、切换标签与输入变化均使待展开请求失效，旧响应不得重新打开浮层。
- 地址建议复用上述组合框语义，网页行采用两行：`text-xs` 标题、`text-2xs text-muted-foreground` 域名与必要路径，图标 `size-4`；行 `rounded-md px-2 py-1.5`，候选最多八条，结果区受可用视口高度约束并内部滚动。
- 原始输入动作始终保留，明确区分访问、搜索与切换标签。搜索项注明引擎/历史来源；在线结果不改写输入框、不抢占用户已选中的行。空输入仅展示本地最近记录。
- 删除操作在行末独立区域保留布局位置，使用 `Button variant="ghost" size="icon-2xs"`、tooltip 与 `aria-label`；图标加载失败回退通用图标。历史搜索词与在线搜索词必须可区分，在线项不提供删除历史按钮。
- 地址建议高亮使用 `--browser-suggestion-active-bg`：浅色引用 `accent`，深色在 `popover` 上混入少量 `foreground`，避免深色 `accent` 与浮层同色导致选中不可辨认；文字统一使用 `foreground`。
- 地址建议区分「选中」与「悬停」两档：选中项（初始为首行，只随上下方向键移动，回车打开的就是它）用 `--browser-suggestion-active-bg` 深色底；鼠标悬停的其他行用 `--browser-suggestion-hover-bg` 浅色底，移出列表即消失。悬停不得改变选中项，也不得撤销或改写输入框里的补全（组合期改写输入框会打断输入法，残留的预编辑串会以「假上屏」的形式混进下一次输入）。点击推荐项直接打开该项，组合期同样如此。
- 上下方向键由地址栏自己移动选中项，列表首尾循环（最后一项按 ↓ 回到第一项，第一项按 ↑ 跳到最后一项），并把选中项回填进地址栏：首行带补全时回填补全形态（用户输入 + 选中的后缀），移走再回来也恢复成补全；原始输入行回填用户敲的文本；网页与标签行回填带协议的完整地址；搜索词行回填搜索词；除补全形态外光标一律放在末尾。在回填的内容上继续键入即以它为新输入重新查询；在线结果晚到不改变选中项与回填内容。
- Esc 逐级回退：选中其他行时回到首行（恢复补全）；首行带着补全时撤掉补全、列表保留；首行无补全时收起列表；列表已收起时焦点交回网页。失焦沿用现有规则，地址栏回到当前网页地址。
- 在线联想开关放在浏览器设置现有搜索分组，默认关闭，说明关键词会发送给所选引擎；请求失败用结果区轻量状态提示，不影响本地选择和导航。

### 右栏新标签页

- 右栏没有空状态：展开空面板时补一个新标签页（停在空白页、不归 Agent 的 Browser 标签），收起时只剩没用过的新标签页就一并撤掉；关掉最后一个标签仍收起面板。底部 dock 打开时照旧自带终端。
- 新标签页是空白 Browser 标签的内容区，地址栏留在上方面板工具栏。参考 Claude：内容整块纵向居中，自上而下是欢迎语、工具卡片、本机服务。欢迎语是一组居中的标记与文字（FtAi 标记 `size-12`、主标题 `text-lg font-medium text-foreground`、副文案 `text-xs leading-5 text-muted-foreground max-w-xs`），三者间距 `gap-3`。内容列 `mx-auto flex min-h-full w-full max-w-xl flex-col justify-center gap-6 px-6 py-10`，内容超出可视区时整页纵向滚动。
- 本机服务只在真有服务或探测失败时出现：没有服务的正常状态整段不渲染，不留标题与空状态文案。段标题走紧凑档 `text-xs font-medium text-muted-foreground` 并居中（有服务时附 `font-normal` 的「 · N」），「无法探测本机端口」同样居中；服务行照常左对齐，文字与卡片图标同样内缩 `px-3`。
- 工具卡片与「＋」右键菜单列出同样的功能项、同样的顺序（除浏览器外全部可用项，单例已开着也照常列出）。卡片固定两列，自身容器窄于 22rem 时退回单列，不用媒体查询；卡片 `h-11 rounded-surface-inner border border-border/70 bg-background px-3`，hover `bg-accent/60`，图标 `size-4 text-muted-foreground`，名称 `text-sm font-medium` 单行截断，行尾 `ShortcutHint`。
- 点工具即原位替换：新建出的标签落在新标签页的位置、新标签页撤掉；单例已开着时切过去并撤掉新标签页。
- 「＋」左键紧挨当前标签新建标签页（与 Cmd/Ctrl+T 同一路径），tooltip 写明「新建标签页」与快捷键；右键或菜单键（Shift+F10）打开功能菜单。
- 标签快捷键沿用浏览器约定、不进可配置注册表：Cmd/Ctrl+T 新建，Cmd/Ctrl+Shift+T 重新打开最近关闭的标签（只收能跨重启恢复的标签，新标签页不收），Cmd/Ctrl+Shift+[ / ] 在同一面板内循环切换，Cmd/Ctrl+Alt+W 关闭其他标签。作用于焦点所在面板，焦点在主区时依次取可见的右栏、底部 dock；网页获得焦点时由主进程转发同一组判定（`packages/shared/tab-shortcuts.ts`）。快捷键关闭与点击关闭共用 Side Chat 确认与补位动画；标签右键菜单的「关闭 / 关闭其他标签页」行尾标出对应快捷键。

### 内置浏览器 Agent 光标

- Agent 操作内置浏览器时用 `stores/react/browser.ts` 的 Agent 光标指示落点：`primary` 实心圆点加 `primary-foreground` 描边，外圈是 `primary` 低透明度的柔和光晕；点击时外圈向外扩散一次后消失。不做箭头、不带名牌，与用户自己的系统光标在形态上区分开。
- 尺寸、描边、外圈透明度、扩散时长与放大倍数、空闲变淡的时间与透明度、透明度过渡时长、位移时长一律取共用常量 `packages/shared/browser/agent/agent-overlay-style.ts` 的 `AGENT_CURSOR_STYLE`（经 CSS 变量交给样式），Chrome 扩展注入的光标用同一份常量，两边外观一致；组件内不另写这些数值。
- 光标画在 `BrowserPanel` 的 webview 容器之上（面板内局部 `z-20`，低于查找栏的 `z-30`），`pointer-events-none`、`aria-hidden`；不注入页面 DOM，因此不出现在 `browser_screenshot` 里，也不参与遮挡检测。
- 三态显隐：动作中不透明；空闲一段时间后降为半透明，表示「Agent 仍在用这个标签」；这一轮结束（标签离开 Agent 控制状态，含停止、核心进程停止或重启）一律消失，Agent 自己开的页也一样，之后到达的指针事件丢弃。「减少动态效果」下只保留透明度过渡，不做位移与扩散动画。

### 内置浏览器 Agent 光晕

- Agent 控制某个标签期间（从本轮第一次碰到它起，到这一轮结束），`stores/react/browser.ts 的 Agent 光晕` 在 webview 四周画一圈主色内描边加柔光，缓慢呼吸；没被 Agent 碰过的标签没有光晕。
- 颜色消费 `primary`，跟随明暗主题；几何与呼吸节奏取共用常量 `AGENT_GLOW_STYLE`（Chrome 扩展注入的光晕用同一份，颜色固定为浅色主题主色 `AGENT_OVERLAY_LIGHT_PRIMARY`）。
- 与光标同层（`z-20`，排在光标之前），`pointer-events-none`、`aria-hidden`，画在 FtAi 叠层上、不进网页，截图截不进去。「减少动态效果」下不呼吸、常亮。

### 画中画（agentView）

Agent 操控内置浏览器（批 2 起还有电脑操控）时贴在对话区里的只读小窗（`components/react/chat/AgentView.tsx`，状态在 `stores/react/agent-view.ts`）。显示谁、何时取流、退场、收起与隐藏都由核心决定，组件只读状态、发操作、给画面容器（`attach`），不自己判断显隐。几何 token 是 `--agent-view-*`，样式类是 `.agent-view-*`（`styles/react-agent-view.css`），组件内不写等价字面量。

- **挂载位置**：`components/react/chat/Workspace.tsx` 的 `section[data-chat-main]` 里一层 `pointer-events-none absolute inset-0` 的定位层，只有小窗本身接指针。层级 `z-30`：高于输入框的 `z-20`（同一个 `section` 层叠上下文里的局部约定），低于拖放附件遮罩的 `z-50`。跟着主窗口一起被盖住、最小化，不做系统级窗口。设置页盖住工作区、或右栏「完整视图」盖住对话时（判据同 `PanelWorkspace` 的 `mainCovered`），浮层不渲染（撤掉画面容器，核心随之停流），回到对话后恢复。
- **几何**：落点由 `lib/agent-view/agent-view-geometry.ts` 算：停在对话区四角之一，距左右边 12px（`AGENT_VIEW_INSET_X`）、上下边 8px（`AGENT_VIEW_INSET_Y`），默认右上。这组数对齐「来源」摘要卡（`.chat-summary-card` 距右 0.75rem、距顶 0.5rem、宽 `--chat-summary-width` 17rem）：有来源卡片时画中画默认停在它正下方、右边与它对齐，没有时占它本来的位置；改来源卡片的位置或宽度要同步这几个常量。大小按卡片**长边**算（横版、正方形是宽，竖版是高）：默认 272（等于来源卡片宽），可调 240–400，另一边按画面宽高比算，未知时按 4:3 横版；偏好 `agentView.width` 记的就是长边（沿用原来的键名），旧版本记下超过 400 的值时按 400 显示、不改写，下次调大小松手才写入。要避开的是输入框卡片（`[data-composer]`）、占着输入框位置的其他底部卡片（标 `data-agent-view-avoid`，如外部应用只读会话的提示条及它换出的审批卡）与「来源」摘要卡（`aside.chat-summary-card`），都取元素实际大小、不取整行；只沿竖直方向让：与卡片横向重叠、在对话区上半部的（摘要卡）把上沿压到它下方，在下半部的（输入框）把下沿抬到它上方，中间都隔 12px（`AGENT_VIEW_GAP`）。胶囊按同一个落点停。放不下时按比例缩小、不另设下限；停靠的角上横向或竖向已经没有可停的空间（例如摘要卡被内容撑满了那一列）时不显示画中画与胶囊（`agentViewFits`），空间回来时重新显示，不压成 1px、也不越出对话区。
- **放不下时缩小**：卡片宽度不超过对话区宽度扣掉左右各 12，高度不超过上面算出的可停高度（对话区高度 − 上下各 8 − 输入框高度 − 输入框与卡片之间的 12）；哪一边超出都按宽高比整体缩小，两者都超出时取缩得更小的那个。缩小后可以小于 240（放得下优先，不另设下限），偏好里记的长边不变，对话区变大后恢复。这样卡片不越出对话区，调大小手柄始终在可见范围内。
- **量几何的时机**：对话区与要避开的元素尺寸变化时（ResizeObserver、窗口 resize），要避开的元素插进或移出对话区时（MutationObserver，只认增删的节点本身是、或含有输入框、底部卡片、摘要卡；流式输出的文字不触发，窄屏点开的摘要卡就是这样新插进来的），以及核心状态每次变化、拖动或调大小开始与松手时都重量一次：输入框、摘要卡的位置可能在尺寸不变时就移动了。新插进来的摘要卡同时登记进 ResizeObserver，区块晚到、从 0 尺寸变得可见时也能跟上。
- **外观**：卡片圆角 `--agent-view-radius`（`--surface-inner-radius`，12px），描边 `--agent-view-card-border`、投影 `--agent-view-card-shadow`，画面底色 `bg-muted`。浅色下是 `border` 的 70% 加 `--popover-shadow`；深色页底（#181818）上黑色投影几乎看不出，深色分支改用 `--border-heavy`（16% 白）描边加 `--modal-shadow`。画面（内置浏览器挂的 `video`）用 `object-fit: cover`：取流的帧上限是 1280×720，与被控网页的排版尺寸同为 16:9，正常没有黑边；窗口小于 1280×720 时网页按近似 16:9 排版，帧里可能补一两像素的边，卡片宽高比与网页一致，cover 正好裁掉。叠放时最近操作的在最前，后面的卡片每层向上错开 `--agent-view-stack-offset`（8px）并缩小 `--agent-view-stack-scale`（4%），只露出上沿，最多 3 张。只有最前那张取流；后面的卡片不挂画面，只显示底色 `bg-muted`，轮到最前时才开始取流，离开最前就停。
- **悬停态**：平时只有画面。指针进入小窗（或键盘聚焦到里面）时，顶部出现一条控件行：左侧是胶囊形的应用名或网站域名（`popover-card rounded-full px-2 text-2xs`，超长截断），右侧是「收起」（`IconArrowsDiagonalMinimize2`）与「隐藏」（`IconEyeOff`）两个 `icon-2xs` 按钮，同样坐在 `popover-card rounded-full` 底上，各带 tooltip 与 `aria-label`。「隐藏」打开 `DropdownMenu`，两项依次是「只隐藏这个对话」「隐藏全部在跑的对话」。卡片显示宽度小于 320px 时控件行改成紧凑形态（`data-compact`）：域名改为 `sr-only`（读屏仍读得到），两个按钮缩成 20px（`size-5`、图标 12px，同「消息气泡上 20px 的 hover 微钮」这一档），tooltip 与 `aria-label` 不变；320 无依据，用户 11-13 认可。控件行显隐不加过渡（见「hover 变色不做过渡」）。
- **点画面**：整块画面是一个按钮（指针保持全局的默认箭头，不用手形），点它调卡片的 `focus()`（内置浏览器展开侧栏并显示那个标签，画中画随之被压掉）。按下后移动超过 4px 算拖动，不再算点击。小窗只处理落在自己 DOM 里的指针事件：「隐藏」菜单在 portal 里，React 合成事件仍会冒泡上来，不挡掉的话点菜单项会被当成点画面。
- **拖动与调大小**：拖动画面跟手移动，拖动中整张卡片夹在对话区以内（贴着边界算，不留停靠时的边距），松手按中心所在象限吸附到最近的角；调大小的手柄（16px 方块）在离停靠角最远的那个角（停在右上时在左下），卡片按比例缩放：水平、竖直两个位移各自按宽高比换算成长边的变化（横版长边是宽，竖直位移乘宽高比；竖版长边是高，水平位移除以宽高比），取动得多的那个加到长边上；手柄与调大小过程中显示对应方向的双箭头指针（左上/右下的角 `nwse-resize`，右上/左下的角 `nesw-resize`），拖动中是 `grabbing`。全局样式把所有元素的指针固定为 `default !important`（`styles/index.css`），这几处同样写 `!important`、靠更高的选择器优先级胜出。按住移动超过 4px 才向核心开始手势（`beginDrag` / `beginResize`），只按一下手柄不算调大小；松手调 `release`，Esc 或没有按键却还在移动（松手被别处截走）时调 `cancel`，都不写偏好；核心把 `gesture` 置回 null（画中画整个不再显示）时组件立刻停止跟手、回到吸附位置。吸附回角与改大小是几何变化，用 `--agent-view-snap-ms`（180ms）过渡，拖动中不过渡；「减少动态效果」下不过渡。
- **收起**：缩成停在原角的胶囊（`popover-card rounded-full`，高 `--agent-view-capsule-height` 32px），里面是被控网站的图标（`--agent-view-capsule-icon` 20px 圆形，`-space-x-1.5` 错开叠放、每个带 `ring-2 ring-popover` 隔开），最多 3 个，后面一个 `size-2` 的 `bg-primary` 「操控中」动态点（`animate-pulse`，减少动态效果下常亮）；全部卡片都已结束时动态点换成 `success` 色的 `IconCheck`。整个胶囊是一个按钮，点它原地展开。没有图标或图标加载失败时用 `IconWorld` 占位，颜色用 `text-foreground`（胶囊底与 `bg-muted` 在深色下同一档亮度，弱化色的地球几乎看不出）。
- **完成效果**：卡片 `done` 后（「画面不可用」的卡片也一样，完成效果排在后面、盖在它上面）画面压一层 `bg-background/70`，中间是网站图标（32px 圆形）右下角挂一个 `bg-success text-primary-foreground`（`primary-foreground` 明暗主题都是白）的 16px 圆形 `IconCheck`，不再画光标。约 30 秒后由核心退场。
- **画面不可用**：卡片 `unavailable` 时不显示画面，`bg-muted` 上居中显示网站图标与「画面不可用」（`text-xs text-muted-foreground`），不报错、不弹提示。什么时候算不可用由画面源决定；内置浏览器（`stores/react/browser.ts`）是取流失败、主动播放被拒、拿到画面 5 秒内没有第一帧、画面中途断了，每轮先立刻重取一次，再失败才显示，等页面再加载完成或画中画重新显示时再取。重取期间画面区只是空的 `bg-muted`，不闪「画面不可用」。
- **虚拟光标**：画在画面之上，结构与类名复用「内置浏览器 Agent 光标」的 `.react-browser-agent-cursor`，尺寸与时长同样取 `AGENT_CURSOR_STYLE`；位置按卡片给的 0–1 比例乘画面尺寸。`pulse` 增加时播放一次点击扩散，静止 `idleAfterMs` 后降为半透明，卡片 `cursor` 为 null 时淡出。
- **对话顶栏「操控中」**：只在这个对话有卡片、并且画中画被隐藏（单独隐藏或「总是隐藏画中画」）时出现在 `ChatToolbar` 的操作槽最前面，`icon-xs` 的 `page-toolbar-button`，图标 `IconPictureInPicture`，配 tooltip 与 `aria-label`；点它调核心的 `showSession`。
- **设置页**：「集成」组「电脑操控」之后的核心页「画中画」（`IconPictureInPicture`，与顶栏图标同一个身份），只有一行开关「总是隐藏画中画」，由 `SettingsPage` + `SettingsGroup` + `SettingsRow` 组成，开关用 `ui/switch` 并给 `aria-label`。
