# 对话流、输入框与审阅规范

> 所属规范：[UI 风格规范](../UI-STYLE-GUIDE.md)。覆盖聊天输入框、消息气泡、活动轨迹、交互卡片、产物卡、Diff 与批注。

## 一、聊天输入框与底部工具栏

### 聊天输入框（Chat Composer）体系规范

React 输入框沿用本节 contenteditable、chip、菜单和几何；菜单与滑杆使用 Radix 原语。发送、停止、压缩、Goal 与排队由同一应用编排门禁处理，组件不得绕过状态层直接提交。

对齐 Codex 输入框及各层级组件规范：
- **卡片外壳与光影**：采用 `rounded-[1.5rem]`（24px）大圆角胶囊形态，使用 `border: 0` 无硬边框设计。亮色下由 `--elevation-composer`（1px 极淡环境阴影 + 柔和漫反射）勾勒轮廓，暗色下采用 `inset 0 0 1px 0 rgba(255, 255, 255, 0.15)` 细内高光边缘；聚焦（focus）时保持静止纯净，不产生蓝色描边或外发散光晕。
- **正文编辑器**：`chat-input-typography`，与消息正文共用系统字体、14px 字号和 430 字重，编辑区保持 24px 行高、左右 `px-3`（12px，附件行与引用 Chip 行同一内边距）、最小高度 `min-h-15`（60px），空输入框卡片总高与 Codex 一致为 100px（含 1px 轮廓）；占满横向可用区域，内部行内 Chip（Skill、插件提及等）采用 `rounded-md` 边框药丸与中性轻质背景，不抢占阅读视觉重心。占位符用 `muted-foreground` 叠 0.35 不透明度，即工具条次级文字色再减半（对齐 Codex 占位符 = 次级色 × 0.5）。
- **底部工具条（Composer Toolbar）**：
  - 采用 `h-7`（28px）控制行高与 `px-2 pb-2` 间距（`+` 与发送按钮距卡片边 8px，对齐 Codex），左侧为操作扩展区（`+` 菜单、Agent 预设、权限模式切换、数据菜单、目标拟定状态），右侧为上下文进度、模型与推理强度切换菜单及发送/停止主按钮。
  - **按钮规格**：辅助按钮使用全圆角（`rounded-full`）与柔和中性悬浮填充（`hover:bg-muted/60`），字号 `text-composer font-normal`；`+` 用前景色，权限模式、数据菜单、推理强度与模型菜单箭头用 `text-muted-foreground/70` 次级色，模型名用 `text-foreground` 常规字重，模型名与推理强度之间只留间距、不加「·」。左侧的权限模式与数据菜单只放图标加文字，不带下拉箭头；右侧模型胶囊保留 `size-3` 箭头。主发送/停止按钮为 `size-7 rounded-full bg-foreground text-background`。
  - **Agent 预设**（`chat/ComposerToolbar.tsx`）：只在还没发出第一条消息的新对话里、且有两个以上预设时出现（发出之后预设定下、不能再换，触发器随之消失），放在 `+` 之后、权限模式之前。触发器同权限模式：`IconUserCircle` 加预设名，不带箭头。菜单同权限模式的菜单：`DropdownMenuLabel` 一行，每项是 `font-medium` 的名字加一行 `text-xs text-muted-foreground` 说明（插件没给说明时只有名字），当前项行尾 `IconCheck`；浮层 `w-max min-w-64 max-w-80`，说明超宽时折行。内置预设的名字与说明按语言给。
  - **数据菜单**（`chat/ComposerToolbar.tsx`）：触发器上的已勾选源数做成 `h-4 min-w-4 rounded-full bg-primary/15 text-primary text-3xs` 计数徽标（浅底主色，避免实底蓝在灰字工具条里太跳），而不是拼进文字（窄档文字会隐藏、徽标要留下）；有勾选时触发器整体提到 `text-foreground`，与模型名同档。浮层固定 `w-80`，按源分节、节间 `DropdownMenuSeparator`：源行 `text-xs font-medium` 带三态方框（全勾 / 部分勾 `IconMinus` / 未勾），分类行 `pl-7 text-xs text-muted-foreground`、勾选后转 `text-foreground`，行尾用 `text-2xs tabular-nums text-muted-foreground` 标条目数。勾选行直接用 公共 `DropdownMenuCheckboxItem` 画 `size-3.5 rounded border` 方框——ui 封装只画「勾」不画框，十几行分类里分不清哪些没勾。源行**双向 sticky**：滚过的源行按序钉在顶部叠成一摞、未滚到的钉在底部叠成一摞（同一元素同时给 `top = i × 行高` 与 `bottom = (n − 1 − i) × 行高`），任何时刻所有源名可见；为此行高固定 `h-7`，源行满宽 `rounded-none bg-popover`（钉住时要盖住底下滚动的行，高亮改用不透明 `bg-accent`），分类行 `mx-1 rounded-sm`，滚动容器放在浮层内层，上下 4px 留白放在滚动容器外层（放在滚动容器上会从两摞外侧漏出滚动中的行），滚动条用 `.scrollbar-none` 整个不画（8px thumb 会压住行尾条目数，底摞源行已提示下方有内容），「在设置中管理数据源」页脚固定在滚动区之外。
  - **模型菜单的标识与资料卡**（`chat/ModelProfile.tsx`，输入框与已安排的模型菜单共用）：标识跟在模型名后，`h-4 rounded-full px-1.5 text-3xs font-medium`，推荐 `bg-success/10 text-success`、昂贵 `bg-warning/10 text-warning`，不推荐用 `bg-muted text-muted-foreground`（只提示不报错，不用 `destructive`）。模型名先省略、标识不压缩；输入框菜单在有标识时把模型视图放宽到 `w-80`，没有标识时保持 `w-60`。说明与能力放在模型行的 Tooltip 里（不用 HoverCard：卡片开着时按 Esc 要能一次关掉菜单），悬停或键盘聚焦后展开，朝菜单左侧弹出（`w-64 p-3 text-xs`）：模型全名 `font-medium`，说明 `text-muted-foreground`，能力用 `dl` 两列（`grid-cols-[auto_1fr] gap-x-3 gap-y-1`，标签 `text-muted-foreground`）。模型没有资料时不包卡片，行的结构与原来一致。
  - **Orchestrator 项**（模型目录里带 `orchestrator` 标记的合成项，一条路由可以有几项，规则见 `docs/rust-host/orchestrator.md`）：它没有可选的推理强度。选中时触发器只显示模型名，不显示强度；打开菜单直接进模型列表，不经强度视图；在列表里选它之后菜单直接收起。说明由宿主随资料卡给出，行的写法与其他模型一致。
  - **@ 联想浮层**：与斜杠菜单同构，不设浮层头行（查询词已在输入框可见），「插件」「数据」「文件与文件夹」各自用 `text-2xs font-medium text-muted-foreground` 分节标题；有查询词时数据分节标题改为「匹配「词」的数据」，标题里命中的字符用 `text-primary` 强调（片段来自 `lib/text-highlight.ts` 的 `highlightMatches`，与浏览器地址联想同源，不拼 HTML）。
  - **@ 文件联想行**：复用 `.slash-command-item` 整行点击与键盘选中态，行首使用 `size-3.5` 文件／文件夹图标，相对路径用 `text-xs font-medium`，目录保留末尾 `/`，悬浮显示完整路径。每次最多展示 8 条；空查询和以 `/` 结尾的目录查询按目录在前、名称排序，其余按搜索相关度排序。选中后在光标位置插入现有本地资源链接 chip，只显示文件类型图标与相对路径，不再叠加 `@` 前缀，保存完整文件地址；`@` 仅作为联想触发符。选择目录表示引用目录，继续输入路径才浏览子目录。
  - **文件类型图标**：输入框本地链接、用户／Agent 消息中的本地链接和 `@` 文件候选共用 `lib/file-icon-metadata.ts` 的文件类型规则。未知类型使用普通 `IconFile` 图标，不因绝对路径或行号定位而显示双括号。TS/JS/Rust/Python/Go 与 Vue 沿用文件树已有字母徽章或标志，文档、图片、配置、压缩包、音视频等按类型显示；普通类型只用语义色，已有品牌徽章保留自身品牌色。目录继续使用文件夹图标。
  - **@ 数据联想行**：行首不用图标而用 `.slash-command-kind` 文字药丸标出层级（数据源 / 分类 / 接口），`rounded-full text-3xs font-medium`，固定 `min-width: 2.25rem` 让各行标题对齐；接口药丸用 `bg-primary/15 text-primary` 浅底实心突出，数据源与分类用**描边空心**药丸（`0.5px` 发丝线 `foreground/14` 描边、`foreground/62` 文字，1px 描边配 10px 字过重）——灰底药丸会在高亮行的灰底上融掉。标题 `text-xs font-medium`，标识符样式的标题（纯字母数字与 `-_./:`）加 `font-mono`；辅助文字 `text-2xs text-muted-foreground` 紧跟在标题后（`gap-2`），不靠右对齐：接口给「源 / 分类」路径，分类给「源 · N 项 · 注入导览与读取指引」，数据源给「N 项 · 注入导览与读取指引」。
- **附件与引用 Chips**：
  - 文件与图片附件列表采用 `rounded-xl` 卡片，细边框配合轻质微阴影；
  - 划词评论/引用/选区等 Chip 统一使用 `h-7` 紧凑高度、`rounded-lg` 与 `text-xs`，与工具条视觉基准线协调一致。
- **项目栏（新对话页）**：对齐 Codex composer 上方的 action bar，只在 intro 态出现、位于输入框卡片**上方**，发出首条消息后整栏收起，输入框本身不位移。栏左右各比卡片收进 13px，只圆上面两角（16px）；底部多垫 16px 再用等量负外边距塞到卡片圆角下面，使两者连成一体；底色消费 `--composer-project-bar-bg`，不画描边与投影。栏内依次为项目、启动模式（本地 / 新工作树）、分支三个 Chip：`h-7 rounded-full px-2 gap-1.5 text-composer text-foreground`，图标 `size-4`、不带下拉箭头，悬停 `bg-foreground/5`，单个 Chip 最宽 `max-w-56`，Chip 间距 8px；放不下时整行横向滚动且不画滚动条。项目图标与侧栏身份一致：本地项目 `IconFolder`，远程项目 `IconServer`。

### 只读对话的输入区

外部应用声明不列出的对话（`chat/AppSessionNotice.tsx`）不能在桌面端继续，输入框的位置换成一张提示卡：外壳、遮挡与位置同输入框（`.react-composer-shell`、`.react-composer-occlusion`、`.react-composer-card`），卡内一行 `px-4 py-3`，左边 `text-sm text-muted-foreground` 的说明可以折行，右边 `outline` 的 `xs` 按钮进应用（应用没有视图时不放）。有待审批或提问时同输入框一样换成交互卡片。归档对话的只读预览不同：不放输入区，只在标题下方写一行状态。

会话用的 Agent 预设不在了（提供它的插件停用、卸载，`chat/PresetNotice.tsx`）时同样换成提示卡，卡里只有一行说明、没有按钮；插件重新启用后输入框回来。

### 新对话页（Intro）

- 对齐 Codex 首页：只有标记与一行标题，**不放建议卡、示例提示或其他引导**；输入框与对话中处于同一位置（卡片底边距页面底 16px），不再抬到页面中部。
- 纵向排布：舞台 `pt-6`，上区与占位下区都是 `flex-1 basis-0`，上区 `pb-24` 且内容底对齐，下区最小高度等于 composer。于是标题底边恒在页面中线上方 36px，随窗口高度移动。
- 标记 48px、四周 4px 外边距（与 Codex 56px 图标的可见图形等大），整体前景色 30% 不透明度，悬停 40%，不加过渡；标记与标题间距 24px。
- 标题 28px、常规字重 400、1.2 倍行高、不收字距，`text-foreground`、居中、不可选中。这是全应用唯一的展示级大标题，字号档位表不设对应档，只在聊天 Intro 样式里声明。舞台覆盖消息区但不重挂消息列表或输入框，隐藏时退出焦点序列。主聊天保持完整消息视口，输入框悬浮在底部 4px，叠加自身 12px 下内边距使卡片距页底 16px；消息列按实测输入框高度加 4px 留白，不设「回到底部」按钮；贴底时只随消息进展与这段留白跟随到底，展开、收起卡片不拉动视图。品牌标记的 SVG 裁剪 id 按实例隔离；减少动态效果时不进入等待 animationend 的播放态。

### 输入框底部工具栏

- 工具控件统一为 28px 高；纯图标按钮使用 28×28px 点击区域,内部 16px 图标居中。
- 独立工具之间使用 `gap-1`(4px)；紧密关联的“图标入口 + 相邻文字胶囊”使用 `gap-0`,依靠各自 8px 内部留白形成 16px 的可见元素间距。不要再给子项叠加同方向 margin。文字胶囊使用 `px-2`(8px)和 `gap-1.5`(6px),避免基础 Button 的宽松间距放大紧凑工具栏。
- 工具栏弹层的一级内容 inset 统一为 12px。自定义分区弹层可以用外层 `m-1`(4px)+ 菜单项默认 `px-2`(8px)实现,不得再在菜单项内容上重复增加水平 padding。
- 工具栏按**自身宽度**分两档，容器查询写在工具栏行上（`container-type: inline-size`、`container-name: composer-toolbar`），不得改用媒体查询：右侧边栏拉宽会挤窄输入框，但窗口宽度没变，媒体查询看不到这件事。宽档（> 480px）显示全部文字；窄档（≤ 480px）隐藏带 `.composer-toolbar-detail` 的次要文字——权限模式文案（只留盾牌图标）、数据菜单文案、模型胶囊尾部的推理强度——把宽度让给会被截断的模型名。工具条内的子组件直接挂 `.composer-toolbar-detail` 即可。收起文字的图标按钮必须把当前状态写进带插值的 `aria-label` 文案（`chat.composer.selectPermissionModeCurrent`），不得用字符串拼接，否则读屏只剩通用动作名。
- 上下文用量环是可选件:默认不显示,由设置页「常规」的开关控制,收起时工具栏右组不留占位。
- 模型胶囊只写文字(供应商前缀 / 模型名 / 推理强度),不带模型 logo；图标只出现在模型菜单的选项行里,
  用来在同名模型间区分来源。
- 模型与推理强度菜单(`chat/ComposerToolbar.tsx`)对齐 Codex 的模型选择器：公共 `DropdownMenu`
  (`w-60`,`side="top" align="end"`),不做级联子菜单,同一浮层里切换两个视图。
  - **强度视图**(每次打开的默认视图)：上方是只包住文字、水平居中的切换行,第一行当前强度
    `text-sm font-medium text-primary`,第二行模型名加 `IconChevronRight`(`text-xs text-muted-foreground`),
    点它切到模型列表；下方是推理强度滑杆 `ReasoningEffortSlider`：24px 胶囊轨道(`bg-switch-track` 加 0.5px
    发丝描边)、`bg-primary` 填充、每档一个 4px 刻度点(填充内 `primary-foreground/30`,其余 `muted-foreground/50`)、
    28px 白色滑块(`--effort-slider-thumb-shadow`)。拖动只预览、松手提交,调档即生效且菜单不收起。
    生成中在底部用分隔线隔出「下一条消息生效」的说明。
  - **模型列表**：按 provider 分组,组标题 `text-xs text-muted-foreground`；选项是单选项,行首模型图标、行尾勾。
    选中任一模型(含当前模型)都回到强度视图,菜单不收起。已注册托管模型扩展的组标题行尾放 24px 的 `IconRefresh`
    刷新项(配 tooltip 与 `aria-label`),组标题用上下等距的 `py-1` 与它在同一 24px 行内垂直居中；
    刷新时图标至少转满一圈并停在整圈处,完成后换成 `IconCheck` 1.5 秒(tooltip 与 `aria-label` 同步改为「已刷新」),
    不受打开菜单时的自动刷新限频约束。
  - 菜单内切换视图时新视图从上方 8px 淡入(打开菜单时不叠加)；只向上位移,滚动容器不会闪出滚动条。
  - 键盘：打开即聚焦滑杆,左右键调档、回车收起；上下键在滑杆与切换行之间移动；Esc 收起。

### 聊天底部面板与终端

- 底部面板（`BottomDock`，`.bottom-dock`）是核心组件，承载文件、审阅、浏览器与功能提供的标签；终端是其中一种
  功能标签（终端插件的界面一半，`packages/plugins/terminal-controller/src/client/feature/`）。面板入口位于主窗口标题栏右上按钮组，固定排在右侧边栏开关左边；使用
  `Button variant="ghost" size="icon-xs"` + `IconLayoutBottombar`，展开态沿用标题栏按钮的
  `page-toolbar-button` 的 `aria-pressed="true"` 状态。入口必须有本地化 tooltip 与 `aria-label`，只在本机聊天
  作用域、且面板有标签或能带出默认标签（如终端）时显示——不存在空的底部面板。
- 底部面板是工作区网格的直接子项，使用 workspace 级 absolute 覆盖层贴住底边并横跨聊天列与
  右侧边栏；层级高于右栏内容、低于主窗口标题栏。聊天主列以同一份实时面板高度作为 bottom
  padding，使 composer、消息列表与空态一起上移；不得在 `ChatInput` 或 `MessageList` 再算第二份
  inset。右侧栏保持全高，底部由面板覆盖而不是参与压缩。
- 展开与收起使用底部滑入/滑出动画，聊天主列的 bottom padding 按同一时长和 easing 同步过渡；
  减少动态效果时禁用两者的位移与 padding 动画。底部 dock 与右侧面板沿现有标签模型保活，收起不结束 PTY；只有关闭终端标签才清理对应会话。
- 面板顶部提供横向拖拽手柄，向上拖增高、向下拖减小；手柄使用 Pointer Capture，拖拽期间禁用
  高度过渡并统一 `row-resize` 光标，结束、取消和组件卸载都必须清理捕获与全局状态。键盘支持
  上下方向键调整，并提供 separator 语义、当前值和本地化可访问名称。高度由
  `--bottom-dock-default-height`、`--bottom-dock-min-height`、`--bottom-dock-chat-min-height` 与
  `--bottom-dock-max-ratio` 共同约束；仅保留当前窗口内存，不做持久化。
- 底部 dock 与右栏复用 `SidePanelTabsBar`，支持浏览器、审阅、文件与功能标签；本轮只统一工具栏和分隔线，不改变标签归属、拖拽或关闭行为。
- 终端内容区的表面、内边距、前景色、滚动条、字号与选区色统一消费 `--terminal-*` token（定义在终端功能的
  `terminal.css`，随功能装载）；组件内不得硬编码颜色、字号或固定高度。终端本体使用等宽字体、`text-xs` 对应字号和软滚动条，明暗主题
  跟随应用即时更新，不创建独立配色主题。
- 终端内查找条与浏览器标签的页内查找共用同一形态：`popover-card` 绝对定位在内容区右上角
  （`right-2 top-2`、`h-9`），从左到右依次是无边框 `Input`（`h-7 text-xs`）、`text-2xs tabular-nums`
  的匹配计数、`icon-2xs` ghost 按钮（区分大小写与正则两个切换钮，再接上一个 / 下一个 / 关闭）。
  切换钮激活态用 `!bg-sidebar-row-fill-strong !text-foreground` 并带 `aria-pressed`；所有图标按钮必须有
  `aria-label`，切换钮另配 tooltip。⌘F / Ctrl+F 在终端焦点下打开查找条，Enter / Shift+Enter 前后跳转，
  Esc 关闭并把焦点还给终端。匹配高亮消费 `--terminal-search-match-bg` / `--terminal-search-active-bg` /
  `--terminal-search-active-border`（xterm 只接受不带 alpha 的 `#RRGGBB`），明暗主题各自标定。
- 终端里的 URL 与 OSC 8 超链接需按住 ⌘ / Ctrl 点击才在系统浏览器打开，悬停只显示指针光标，不做自定义
  tooltip。
- 光标形态跟随 xterm 的三态：文本区 `text`、TUI 开启鼠标上报后 `default`、悬停链接 `pointer`（列选
  `crosshair`）。全局 `cursor: default !important` 必须在 `.terminal-host` 下逐态覆盖，不得只压一个
  `text` 把后两态一起打掉。
- 终端右键弹出标准 `ui/context-menu`：复制（无选区时禁用）、粘贴 / 全选、清屏 / 查找，图标 + 文字，
  不带快捷键提示。TUI 开启鼠标上报时右键仍弹菜单（与 VS Code 一致）；macOS 保留 xterm 的右键选词。
  菜单关闭后焦点回到终端，选了「查找」则落在查找输入框。
- TUI 开启鼠标上报后，macOS 按住 ⌥ 拖、其他平台按住 ⇧ 拖仍可选文本；不提供"按住 Alt 才把鼠标交给
  TUI"的反向模式。
- 从系统拖文件到终端内容区，按当前 shell 家族（POSIX / PowerShell / cmd）的引号规则把路径粘入终端，多个
  文件用空格分隔，不显示投放覆盖层。终端宿主用 `data-file-drop-owner` 声明接管，聊天区的拖放激活态
  不再把它算作可释放区域。
- 滚轮在 TUI 鼠标上报模式与备用屏下按单元格高度折算成整行、逐行上报，触控板与鼠标滚轮的手感与普通
  缓冲区一致；滚动灵敏度与 Alt 快滚沿用 xterm 默认，不提供 Ctrl/⌘+滚轮缩放。
- 终端使用 WebGL 渲染器（`customGlyphs` 让块状 / 制表字符按单元格几何绘制，TUI 的像素画 logo 与竖线
  才能相接），创建失败或上下文丢失时回落 DOM 渲染器。`--terminal-line-height` 取 1：DOM 渲染器下行高
  大于 1 会在块状字符之间露出背景（显式黑底的像素画会出现黑带）。

### 输入框上方队列、子 Agent、待办与 Goal 状态栏

- 队列、还在跑的子 Agent、待办清单与未完成 Goal 共用主 composer 正上方的唯一状态栏，沿输入框内容列布局，但左右边界要比输入框各内收 16px，
  视觉上是一张延伸到 composer 后方的连续实色 `card`：外层统一使用语义边框、`bg-card/95` 与
  `rounded-surface`，不加阴影（它是输入框的附注，不是压在输入框上的第二张卡），
  内部行不再各自绘制背景、圆角或阴影。
- 状态栏里应用自己的行（子 Agent、待办、Goal、队列）共用 `chat/composer-status.ts` 的几何与字号，比输入框低一档、不抢视线：
  每行 `h-7`（28px）`px-3 gap-2`，行首图标 14px（`size-3.5`）次级色；标题 `text-xs font-medium text-muted-foreground`，
  说明与行尾信息 `text-xs text-muted-foreground/70`，展开箭头 `size-3.5` 同色。插件挂进来的状态行由插件自己画。自上而下依次是 MCP 启动失败提示、插件状态行、队列、子 Agent、待办、Goal，Goal 固定为最靠近
  composer 的最后一行，相邻两部分之间以 `border-t border-border/60` 分隔；任一内容单独存在时仍使用同一个外层，
  不切换 surface 几何。列表超过可用高度时只让队列与展开的待办在各自内部滚动，Goal 行保持可见，
  不能把 composer 推出窗口。队列属于实际后端 thread，切换会话时只展示当前 thread 的
  消息，不得把其他 thread 的内容短暂投影进来。
- 队列是宿主队列的镜像：运行中交给宿主的排队消息（排在当前这一轮之后）与插话（等着插进当前这一轮），
  插话排在最前。宿主取出一条开始运行时，它从卡片区消失、在对话流里出现用户气泡。顺序由宿主决定，不提供排序。
- 宿主没在运行（用户停止后、App 重启后）而队列里还有消息时，队列“停着”：顶部紧凑标题行说明“下一次发送时
  会先发出这些消息”，不提供“继续”；从 composer 发送时停着的消息先于新消息运行，不弹确认框。标题行下方
  不得再叠加列表顶部 padding，只保留消息行自身的上内边距。
- 共用状态栏只在 composer 没有更高优先级交互时展示。审批/问答卡片替换输入框，或加号、`@` 插件、
  `/` 命令及 MCP 等面板需要占用输入框上方内容区时，临时隐藏整个状态栏；权限和模型下拉不占用该
  内容区，打开时继续显示。关闭上层面板后恢复队列、待办与 Goal，不得清理其内容。
- 子 Agent 行与待办同一写法（标题后跟说明或进度）。行首是 `IconLoader2` 转圈（减少动态效果时不转），表示还有子 Agent 在跑，不另写「进行中」。只有一个时说明是委派描述，整行是按钮，行尾 `IconChevronRight`，点开它的会话；有多个时说明是进度「已结束/总数」，行尾 `IconChevronDown`，点开逐个列出：`h-7` 行、`text-xs`，状态图标（12px）与组头转圈同一列、名字与标题左对齐，在跑的是 `text-primary` 的转圈、名字次级色，已完成是 `text-success` 的 `IconCircleCheck`、已结束是 `IconCircleMinus`，名字再淡一档；在跑的排前面，每行行尾 `IconChevronRight`，点开对应的会话。父会话没在跑时，行尾箭头前加「完成后自动继续」。
- MCP 启动失败提示是同一状态栏最上方的一行：`warning` 色警告图标配 `text-xs` 弱化文字，行尾为
  「查看」（`ghost` 小按钮，打开 `/mcp` 面板）与「忽略」图标按钮（`IconX`，tooltip 与 `aria-label` 为「忽略」）。
  所有失败服务合成一行，超过 3 个只列前 3 个并带总数，一个忽略按钮忽略全部。尚未发出第一条消息的新对话不显示；
  打开 `/mcp` 等上层面板时随整个状态栏隐藏。忽略记录持久化，跨对话、跨重启生效；该服务恢复正常，或用户启停、
  编辑、删除它之后，再失败才重新提示。重新加载 MCP 不清除忽略记录（结果已在 `/mcp` 面板里看得到）。
- `/mcp` 状态面板（`chat/SendControls.tsx`）对齐 Codex，每个服务纵排两行、不加「认证」「启用」之类的字段标签：
  第一行是配置名（`text-sm text-foreground`，最宽 60%，与启动失败提示里的名字一致）紧跟运行状态（同为 `text-sm`，
  文案与 MCP 列表的状态相同，不推到行尾）；第二行是认证方式（`text-xs text-muted-foreground`）。只有需要注意的状态才上色：
  启动中、未登录用 `warning`，启动失败、登录失败用 `destructive`，就绪与停用保持次级色。启动失败的服务在第三行用
  `text-xs text-destructive` 直接列出宿主给的失败原因，最多两行，悬停看全文；登录失败的原因在认证方式上悬停查看。
  面板外壳 `overflow: hidden` 不滚动，标题栏固定；只有列表在内层滚动（`overflow-y-auto overscroll-contain`），
  滚动条落在卡片内边距里、悬停才显现，不能让原生滚动条贴着圆角边缘。
- 每个队列项固定为单行紧凑布局。附件、引用、评论和 Skill 等结构化载荷先以本地化
  `N 个…` 摘要排列，随后才显示正文；每一种载荷各自使用独立的
  `rounded-full bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground` 紧凑胶囊，不把多种数量拼成
  一段逗号文本。正文使用 `text-xs text-muted-foreground` 并消费剩余宽度，行高与图标同状态栏其他行（`h-7`、`size-3.5`）。正文存在硬换行时只展示第一行
  并追加省略号，单行内容超过剩余宽度时继续使用 `truncate` 截断，不能让一项撑成多行。空正文时
  只显示结构化摘要；两者都不存在时才使用通用结构化消息占位，不能显示空白行。
  左侧是队列标识：排队用 `IconStackPush`，插话用 `IconCornerDownRight` 并在摘要前加同样形态的“插话”胶囊。
  右侧“插入对话”使用 `IconCornerDownRight` 图标和常显文案（`Button size="2xs"`，与行同高），tooltip 为“提交，但不中断模型运行”，
  只在宿主运行中、且该项还在排队时显示。更多菜单依次提供“编辑消息 / 在侧边对话中打开”，
  再以分隔线隔开排队模式开关；该紧凑菜单项使用 `py-1 leading-5`，分隔线上下仅留 `my-0.5`，
  不能沿用宽松菜单间距把三项拉成大卡片。右侧图标操作使用 `Button size="icon-2xs" variant="ghost"`，
  图标 14px；对某一项的操作进行中时，该项的按钮暂时禁用。
- 队列“在侧边对话中打开”转移完整结构化载荷并直接发送，只有新 Side Chat 可靠接管后才删除原
  队列项。主对话和文件选区操作条则在“引用”旁提供“在侧边对话中提问”：每次新建 Side Chat，
  只把当前选区作为引用预置到 composer，不自动发送；Side Chat 内部的选区仍只允许引用到本对话，
  不显示递归创建入口。文件选区操作条各项同高，并继续使用细分隔线区分。
- “编辑消息”将队列项的正文、附件、引用、Review comments 与 Skills 整份拉回主 composer，并直接覆盖
  composer 原有草稿；队列项随后从宿主队列删除。该行为不创建第二份编辑副本，也不提供恢复被覆盖草稿的
  隐式回滚。App 重启后的队列项只有宿主保存的附件副本，不能再作为 composer 附件，拉回时去掉并提示重新添加。
- compact 期间可以继续排队或插话：宿主在 compact 结束后运行它们。
- “加入队列 / 调整方向（插话）”是全局持久化偏好，入口固定在“设置 → 常规”的“跟进行为”分段控件，不塞进
  composer 的添加菜单；已有队列卡的“更多”菜单提供“关闭排队 / 启用排队”的同一状态切换入口，
  与设置页读写同一偏好。切换只影响之后从 composer 发送的消息，不改写现有队列。两种模式下，运行中发送
  都等宿主接下这条消息后才清空 composer（附件由宿主读取，可能要一点时间）；失败时草稿原样保留并提示原因。
  消息先出现在队列里，宿主取出它时才在对话流中出现用户气泡。模型运行时 composer 有有效载荷则右侧显示
  发送按钮，载荷为空时才显示 Stop，不能让 Stop 永久占住点击发送入口。
- 宿主取出插话时，之前的输出到此为止，之后的输出写进插话气泡后面的助手消息：同一轮被分成
  `旧助手 → 插话 → 新助手`，与历史还原一致。模型消费补充输入不代表 turn 结束：首段助手的“已处理”入口
  必须留在首条用户消息之后，并按整个 turn 的起点继续计时；后续用户消息保持普通右对齐、按内容收缩的气泡，
  不能在展开详情中拉成整行。中间助手片段不显示独立“已处理”、时间或 Fork；整个 turn 真正结束后，
  除最后一段正文外的前置助手输出、工具活动和中间用户消息统一折入最终回答的同一个“已处理”详情，
  持久消息及稳定 ID 仍逐条保留。
#### 待办

- 待办是模型最近一次 `todo_write` 写下的整份清单（宿主的 `todos` 投影），到下一轮开始时由宿主清空，状态栏随之移除这一部分。
- 标题行与 Goal 行同高（状态栏行的 `h-7`），整行是展开/收起的按钮，默认收起：依次是 `IconListCheck`、
  「待办」标题、收起时单行截断的进行中一项，右侧是 `tabular-nums` 的「n/总数 已完成」与
  展开箭头（几何与字号见上面状态栏行的约定）。展开后清单在标题行下方的内部滚动区（`px-3 pb-2 text-xs`）。
- 清单与对话里待办卡片的详情共用 `chat/RunStatus.tsx`：每项前是状态图标（已完成 `IconCircleCheck` + `text-success`，进行中
  `IconCircleDot` + `text-primary`，未开始 `IconCircle`），图标后带屏幕阅读器可读的状态；进行中一项用前景色，其余 `muted-foreground`，
  已完成加删除线。字号随所在位置继承。对话里的待办卡片收起时是「更新待办 n/总数 已完成」（进度用正文字体，不用等宽），展开是清单。

#### Goal 胶囊

- Goal 入口放在权限模式切换后，使用 `h-8 rounded-full bg-muted pl-2 pr-1` 的中性胶囊；前置 `IconTarget` 图标固定 `size-4`，可见文案固定为本地化的“目标”，不得用状态文本替换后造成工具栏宽度跳动。
- 用户通过 `/goal` 进入 Goal 草稿态后才显示胶囊。胶囊本身只展示状态，不承担取消操作；右侧使用 `Button variant="ghost" size="icon-2xs"` + `IconX` 图标作为唯一取消入口，并提供本地化 tooltip 与 `aria-label`。状态文案的 tooltip 继续明确说明当前输入会作为 Goal 发送。

#### Goal 状态栏

- 未完成 Goal 使用共用状态栏最底部固定的一行（状态栏行的 `h-7`），始终最靠近 composer；队列同时存在时以 `border-t border-border/60` 分隔。Goal 行不再绘制独立 surface、圆角、阴影、外边距或负 margin，这些几何只由共用外层承担。
- 共用外层使用 `mx-6 -mb-4 pb-4` 与输入框叠接；输入框作为前景卡片覆盖状态栏下沿，底部被覆盖的区域不得承载文字或按钮。
- 左侧依次展示 `IconTarget` 图标、状态标题、单行截断的当前目标和当前轮数（「第 n 轮」，不显示轮数上限）；状态标题、目标与轮数按状态栏行的标题、说明与行尾信息取字号与颜色，轮数 `tabular-nums`。完整目标通过 tooltip 查看，阻塞时 tooltip 在目标下方附阻塞原因。
- Goal 由宿主运行，没有用时与预算。状态标题四种：进行中、未激活（进行中但宿主没在安排轮次：宿主重启、恢复会话或出错之后）、已暂停、已阻塞。宿主在运行时提供“暂停”，其余三种提供“继续”；轮数用完的阻塞不提供“继续”。已完成的 Goal 不显示状态栏。
- 右侧编辑、暂停/继续、删除均使用 `Button variant="ghost" size="icon-2xs"`，图标 `size-3.5`，每个操作必须提供本地化 tooltip 与 `aria-label`。编辑使用单行输入 `Dialog`（打开时聚焦全选、空值提示必填），删除使用破坏性确认 `Dialog`；请求进行中禁用整组操作，避免并发状态覆盖。
- Goal 完成后隐藏输入框上方的状态栏；完成信息固定在完成该 Goal 的助手回答操作行，位于复制/分叉按钮右侧并以 `|` 分隔，使用 `text-xs text-muted-foreground` 和等宽数字展示本地化的完成状态与总轮数。该回答的操作按钮与完成信息常显，不依赖 hover。

### 对话输入框悬浮遮挡

- 主对话输入框悬浮在消息滚动层上方时，输入框卡片必须使用不透明实色背景，不在卡片内部展示或渐隐底层消息；消息到达卡片上沿后直接由输入框遮挡。
- 从输入框上沿到窗口底部的 composer 列必须连续使用不透明背景封住，包括输入框下沿与窗口底边之间的留白；遮挡范围继承输入框实际宽度，不扩展到整个主内容区，也不拦截指针事件。
- 该区域不得使用透明渐变、半透明填充或依赖 `backdrop-filter` 隐藏底层内容，避免消息文字、引用浮层和 annotation 标记透到输入框内或底部留白。
- 消息内容的实际绘制范围也必须收在同一列宽内；Markdown 列表要预留足以容纳三位数序号的前导空间，不得让 marker 画到列外，再靠扩大遮挡层补救。
- 输入框下方仅服务欢迎态展开动画的装饰层在收起后不得保留会越过输入框边界的阴影。

## 二、对话流、富文本与产物卡片

### 对话流与消息气泡（Message Stream & Bubbles）

- 对话流主内容列与输入框共用 `--chat-column-width`（`ChatView` 中声明）：外框最宽 `--thread-content-max-width`（48rem），两侧各留 16px，宽窗口下内容列为 736px，窗口变窄时只保留两侧 16px（对齐 Codex 线程列）。宽块（表格/代码/Diff）可扩展至 `--markdown-wide-block-max-width` (56rem)。
- 轮次间距使用 `--conversation-item-gap` (1rem)，同轮次紧凑活动使用 `--conversation-grouped-item-gap` (0.25rem)。
- 用户消息气泡采用右对齐，宽度上限消费 `--user-chat-width`（70%），圆角消费 `--user-message-radius`（22px），内边距消费 `--user-message-padding-x/y`（16px / 10px）；参考 Codex Desktop 的普通消息气泡。背景消费 `--user-message-bg`，采用纯净无边框设计，在明暗主题下均通过 `color-mix` 与页底保持微弱明度差。展开按钮与正文共用水平内边距。
- 助手回复采用纯净左对齐正文，顶部「用时」折叠头使用 `.chat-turn-header`（消费 `--chat-font-size`、`--chat-header-foreground` 与 `--chat-header-hover-foreground`，配合 `tabular-nums`）紧凑呈现；中间执行轨迹与最终答复之间使用 `.chat-turn-divider`（消费 `--chat-divider`）连接。
- 生成中顶部显示整轮计时头（对齐 Codex「已处理 xx秒」）：使用 `.chat-turn-status`（与折叠头同字号、字重、颜色，但不可点击、无 hover），其下紧跟 `.chat-turn-divider`。出现条件参考 Codex：最终回答（`ChatBlock.text.phase === "final_answer"`）之前存在任何可见块；没有 phase 的模型把所有已出现的块都视为工作，计时头随第一个块出现，还没有任何块时不提前显示。明确标记为最终回答的首段非空文本到达时，中间轨迹与同 turn 前置片段自动折叠，回答在详情外继续流式显示；头部改用可点击的 `.chat-turn-header`，仍显示运行中计时，直到 turn 结束才改为「用时 xx秒」。用户手动展开后，后续文本增量不得再次收起详情。没有最终回答标记时仍在 turn 结束后折叠；标记晚到时在收到标记后折叠，不按文本内容猜测。包含 MCP App 的轨迹保留原展示与挂载，避免提前折叠重建 iframe。纯直答不显示空折叠头；满 1 秒才挂数字，之前只显示「处理中」；同 turn 只保留一个计时头。底部生成中指示器仍按阶段计时（等待响应 / 生成回复），两者分工不重复。
- 回答下方的操作行（复制、分叉、模型与用量）用消息气泡的 20px hover 微钮（`icon-2xs` 加 `size-5`，图标 `size-3.5`），配 tooltip 与 `aria-label`。「模型与用量」与完成时间一样只在悬停这条回答时出现（最后一条也不常显，弹层开着时保持显示），图标是 `IconInfoCircle`，点开是公共 Popover，宽 `w-64`、内边距 `p-2.5`：标题 `text-xs font-medium`，下面是两列的 `dl`（`text-xs`，左列次级色，右列右对齐、数字 `tabular-nums`），与侧栏项目悬浮卡片的信息区同一写法。规则见 `docs/features/chat-turn-usage.md`。
- 对话流里的耗时文案统一走 `formatDur`：按整秒、单位随语言本地化（zh-CN「1分钟 5秒」、en-US「1m 5s」），高位单位存在时省略为 0 的低位；不得手写 `${s}s` 之类固定英文单位。
- 消息内 Markdown 参考 Codex Desktop 的消息排版：正文消费 `--chat-font-family`（`-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`）、`--chat-font-size`（14px）、`--chat-font-weight`（430）与 `--chat-line-height`（1.625，即 22.75px）；标题、粗体和列表 marker 字重为 600。`--chat-font-weight` 取自全局 `--font-ui-weight`：html/body 的默认字重同为 430（对齐 Codex 桌面端），显式的 `font-normal` / `font-medium` 等照常覆盖。
- Markdown 几何以 `--markdown-space = 字号 / 4` 为基准；h1/h2/h3 分别为正文的 1.5/1.25/1.125 倍（21/17.5/15.75px），h4–h6 与正文同号。这些深层选择器允许按正文 token 比例计算字号，禁止重新写固定字号。普通段落底距为一个 space，相邻段落间距为四个 space；列表行不额外增加上下 margin，列表项内侧留白为 1.5 个 space。引用块使用一个 space 宽的圆角语义竖线，无背景色。行内代码为 0.92em、内边距 1px 6px、圆角 6px、无描边。
- 用户消息 Markdown 保留 Codex 的独立排版：段落 margin 为 0，相邻段落上距 20px，列表缩进 24px，列表项内连续段落不额外加间距。不得让通用段落间距叠加到气泡 padding 上。
- 行内代码消费 `--inline-code-bg` 和 `--inline-code-font-family`，不复用代码块的实色底或全局默认等宽字体栈。字体栈为 `ui-monospace, "SFMono-Regular", "SF Mono", Menlo, Consolas, "Liberation Mono", monospace`，字号为所在正文的 0.92 倍，字重固定为常规 400（粗体和标题中的行内代码也不加粗），行高和文字色继承上下文。背景用 sRGB 混色：60% hover 底色加 6% 正文色，其中浅色 hover 底为正文色 5%，深色为白色 8%。允许长标识符换行，每个换行片段保留圆角和 padding；代码方向固定为 LTR 并隔离双向排版，不影响两侧正文。
- 段落与列表的衔接参考 Codex 的实际效果：正文段落接列表保留段落底距 3.5px；列表接正文留 7px，接任意级别标题留 14px；列表项连续段落间距 14px，嵌套列表上下不额外留白。含汉字的顶层段落紧接另一个含汉字段落时，前段底距为 4px（仍参与正常 margin 折叠）。引用块的首尾子元素外边距归零，内部段落和列表保持正文行高，不能继承引用容器的 21px 行高。顶层正文接 h4 或分隔线之后仍保留 7px 上距；分隔线本身高度为 0，仅绘制边框。验证时须同时对照 margin、行高和实际元素位置，不能仅比较字号。

- **消息编辑**：在原用户消息位置展开整列宽的轻描边卡片，复用正文排版、`rounded-surface`、`border-border/70` 和 `bg-background`，不加阴影。附件只读，显示在卡片上方；正文选区评论沿用已有浮层；引用与审阅评论用与输入框相同的芯片（`ReviewCommentChip`、`MessageAnnotationChip`、`FileSelectionReferenceChip`、`ReferencePill`），可删除，编号批注的评论经评论卡编辑；Review 评论保留原快照。操作使用 `2xs`，图标入口使用 `icon-2xs` 并配 tooltip / `aria-label`。接替后尚未开始发送的编辑在新会话历史底部保留同一张卡片；主 composer 独立，不用其草稿作为编辑缓存。
- **MCP App 与内联可视化（`ftai_visualize`）**：MCP App 放在主视口的常驻资源层；消息和右栏只提供锚点，不搬动 iframe。资源层按锚点定位，并裁切到其所有滚动/隐藏祖先的交集，不能盖住 composer 或设置页；隐藏时移出视口、保留最后尺寸并设置 `inert`。资源层位于消息引用浮层及 composer 下方；主视口统一建立层叠上下文，消息子列不另隔离。普通外部 MCP App 由标题行控制折叠，加载失败后仍可展开参数/文本结果；内置内联可视化（`ftai_visualize` 的 `show_widget`）隐藏技术向的 `server · tool` 折叠头与裸 JSON 参数卡，在流式生成阶段即直接平铺内联画布，加载失败或已关闭时退回单行紧凑状态卡片。内联态最大高度为 `1440px`（`MCP_APP_MAX_HEIGHT`），全局并发活跃名额为 `10` 个（`MCP_APP_MAX_ACTIVE`）：名额占满时优先将离屏最旧的内联实例转入休眠（`hibernated`）并保留最后一次测量高度避免消息流跳动，滚回视口时自动重建；显式关闭 App 则释放活动名额并显示重新打开入口。完整产品规则见 `docs/features/visualize.md`。
- **侧聊（Side Chat）**：复用右栏面板的宽度、分隔线与并排布局（不随主区宽度上下堆叠），只展示当前来源的一组标签。顶部沿用 `.page-toolbar`、`.tab-strip-*`；新建、关闭、收起使用 `icon-xs` 和 tooltip / `aria-label`。收起保留标签，关闭经标准确认 Dialog 后归档侧聊。消息和 composer 复用主聊天组件，各自使用所属会话 id；双窗同时显示时审批的全局键盘导航暂不注册，按钮及输入框本地键盘行为不变。

Orchestrator 模式（`docs/rust-host/orchestrator.md`）里整条交接链是一轮，在对话流里是一条回复。两个方向的交接都是一行交接行（`chat/HandoverRow.tsx`），和执行轨迹里的一步同一套 `.transcript-row`：行首 `IconArrowsExchange`（`.transcript-row-icon`）、标题（`.transcript-row-title`）、行尾 `.transcript-disclosure`，默认收起，点开后全文用 Markdown 放在 `.transcript-item-details` 里的 `.transcript-detail-prose`；上下 `my-1`，不用卡片外壳、边框或底色。规划模型交出（成功的 `exit_plan_mode`）标题是「已交给执行模型」——内容可能是计划，也可能是复查之后的反馈或剩余步骤，标题不写「计划」；两个方向都是这一轮轨迹里的一步：不并进活动组（它是换模型的分界），随轨迹一起折叠，也不另画交接提示。执行模型交回标题是「执行模型已交回规划模型」，宿主要求的交回（执行过长、执行中用户发来消息）是「执行模型按要求交回规划模型」，点开看它的报告。宿主要求交回的那条消息不显示。交回的那次 `enter_plan_mode` 调用也不单独显示，交接行就是它。折叠头、变更卡片、产出与回答下方的控件都按整轮算，只在这一轮结束时出现一次。运行中，输入框上方的状态卡多一行（`chat/RunStatus.tsx` 的 `OrchestratorStatus`）：`IconArrowsExchange` 加标题「Orchestrator」，说明写这一轮的阶段与实际在跑的模型（「规划中 · 模型名」），几何与字号用状态卡各行共用的 `composer-status` 常量，不可点、不展开，排在插件行之后、排队消息之前。

### 对话摘要卡片

聊天区右上角的浮动卡片，从上到下是应用自己的区块——工作区名与「变更」「文件」（项目外的对话没有「变更」时不显示这一块）、子 Agent、产出——再是插件注册的区块（如「来源」）。所有区块都没有内容时不显示卡片，也不让位。产品规则见 `docs/features/chat-sources.md`。

- **位置与让位**：宽 `--chat-summary-width`（17rem），距聊天区上缘 0.5rem、右缘 0.75rem。卡片常驻时消息列表和输入框经 `--chat-summary-inset` 让出它的宽度，聊天列在剩余宽度里居中，不被遮挡。消息列表的滚动区仍铺满整个聊天区、卡片浮在它上面（对齐 Codex），让出的宽度是滚动区自己的右内边距：滚动条贴着聊天区右缘，落在卡片右侧的空隙里（thumb 距右缘 6px、宽 6px，悬停加粗到 8px 也不进卡片），卡片下方的空白处滚轮同样滚动对话。对话区窄于 `CHAT_SUMMARY_MIN_PANE_WIDTH`（856px）时不让位，点开时盖在聊天上。
- **表面**：`rounded-surface`、`--card` 底、`--inset-card-shadow`。它浮在内容之上，所以带阴影，这与消息流内嵌的卡片不同。区块之间用 `divide-border/60` 分隔，区块自己不带外边框。`z-index: 25` 属于聊天区内的局部约定，高于输入框的 20。
- **开关**：页面工具栏的 `icon-xs` 按钮，图标 `IconListDetails`，按下态表示卡片正在显示。
- **区块**：插件经 `chatSummary` 注册，只用公开的 `ChatSummarySection`（标题 `text-xs`、次级色，后面跟数量）与 `ChatSummaryRow`（高 32px、16px 图标、`text-sm` 单行截断）组合，不自画外壳。没有内容的区块返回 null，不留空标题。
- **行尾操作**：行上要有自己的操作（如电脑操控的「撤销本对话授权」）时给 `ChatSummaryRow` 的 `action`，不在行里自画按钮。应用统一画成 `icon-2xs` 的 ghost 纯图标按钮（`.icon-button-tertiary`、14px 图标），`label` 同时是 tooltip 与 `aria-label`。按钮始终占着行尾的位置，平时透明，悬停这一行或行里有键盘焦点（`:focus-visible`）时显现，不加过渡；鼠标点过留下的焦点不算。行主体与按钮是并列的两个控件，不互相嵌套，点按钮不触发整行；可点的行把悬停底色画在整行外壳上，指针移到按钮上时整行仍高亮。`busy` 时一直显现，图标换成转圈并禁用，只禁用这一行。
- **更多内容**：卡片只放几行摘要，末尾给「查看全部」（`IconDots`）。条目背后还有详情的（如来源的路径、调用次数），完整内容放右栏标签；每一行就是全部内容的（应用自己的子 Agent、产出），在卡片里展开全部，这一行换成「收起」（`IconChevronUp`），带 `aria-expanded`。两种都默认 3 行。
- **行上的菜单**：一行点开的是菜单（如产出的「打开方式」）时，应用用 `ChatSummaryRowButton` 当菜单的触发控件，与可点的 `ChatSummaryRow` 同一个外观；它不进插件契约。

### 消息导航条

聊天区左侧的一列短横线，每道一轮，悬停预览、点击定位（`chat/TurnRail.tsx`，样式 `.chat-turn-rail*`）。产品规则见 `docs/features/chat-turn-rail.md`。

- **位置**：距消息区左缘 0.75rem，垂直居中在输入框以上的可见区域；消息列左侧留白不足 48px 时不显示，不压正文。`z-index: 10` 属于聊天区内的局部约定，与自绘滚动条同档，低于引用浮层与输入框。
- **横线**：点击区 36×10px，横线高 2px、满长 26px。常态 `--muted-foreground` 40% 不透明、6px 长；正在看的几轮 `--foreground` 60%；指向的一道 `--foreground` 满长，前后三道依次 20、14、10px。指针或焦点在导航条上时，正在看的几轮退回常态。只过渡横线长度，颜色即时切换；减弱动效时不过渡。
- **溢出**：导航条最高 40rem，超出时自己滚动，用 `.scrollbar-none` 不画滚动条，上下渐隐提示还有更多。
- **预览**：用公共 `Tooltip`，放在横线右侧，宽 20rem。首行 `text-sm font-medium` 单行截断，回复摘录 `text-xs text-muted-foreground` 三行截断。导航条自带一个 `TooltipProvider`，跳过间隔 300ms：预览弹出后在相邻横线间移动立即切换，这是全局「零跳过间隔」的唯一例外，原因是逐道滑过时每道都等 400ms 无法连续浏览。
- **焦点**：横线按钮用 `soft-ring`；导航条只占一个 Tab 位置，方向键在横线间移动。只有键盘焦点（`:focus-visible`）让横线保持放大，鼠标点击留下的焦点不算，否则滚动时点过的那道一直拉满。
- **定位反馈**：跳到某一轮、滚动停稳后，用户气泡底色从 `--foreground` 14% 混色回到 `--user-message-bg`，1.2 秒；减弱动效时不闪。

### 数学公式（Math）

- `MarkdownView` 用 KaTeX 渲染公式，识别 `$…$`、`$$…$$`、`\(…\)`、`\[…\]` 与 ` ```math ` 代码块；只输出 HTML，不输出 MathML。
- 行内公式保持 KaTeX 默认的 1.21em 相对字号，颜色继承正文。块级公式 `.katex-block` 本身是段落，间距跟随段落规则；`.katex-display` 的默认上下边距归零，超宽公式在块内横向滚动。
- TeX 写错时由 KaTeX 用错误色显示原文，不另做错误卡片。

### 代码块与语法高亮（Code Blocks & Syntax Highlighting）

- Markdown 代码块统一采用 `.code-block-card` 容器，包含顶部工具栏 `.code-block-header` 与代码正文 `.code-block-pre`。
- 顶部工具栏左侧展示小写语言标头 `.code-block-lang`，右侧配备独立复制按钮 `.code-block-copy-btn`，支持图标与“复制”/“已复制”状态平滑过渡（持续 1.8s 后自动复原）。
- 顶部工具栏设置 `user-select: none`，用户在正文中拖选文本时不会误选头部语言与按钮文字。
- 代码正文 `.code-block-pre` 消费 `--chat-code-font-size`（12px）与 `--chat-code-line-height`（`max(1.5em, 20px)`），采用等宽字体，支持横向平滑滚动与软滚动条；Markdown 表格字号取代码字号与正文 0.875 倍的较大值。
- 语法高亮采用 GitHub 风格明暗两套配色（`hljs-*` 语义 token），明暗主题均通过透明度与主题底色融合，保持高辨识度与极简质感。

### 表格卡片（Table Cards）

- 核心 Markdown 正文里的表格包进 `.table-block-card`：外壳、顶栏底色与分隔线同代码块卡片。表格在 `.table-block-scroll` 里横向滚动，外框交给卡片，单元格只保留内部分隔线。卡片里的单元格取消正文的 `overflow-wrap: anywhere`，版本号、百分比、代码不在中间断开，放不下时整张表横向滚动。插件与更新说明用的 `MarkdownView` 不包卡片。
- 顶栏 `.table-block-header` 左侧的「表格」由伪元素从 `data-table-label` 画出；右侧 `.table-block-actions` 只放两个 22px 的纯图标按钮 `.table-block-action`：复制（Tabler `copy`，成功后换成 `check` 并变 `--success` 色，1.8s 复原）与下载（Tabler `download`，点开 DropdownMenu 选 CSV 或 Excel）。按钮带 `aria-label`，悬停或键盘聚焦时用与正文链接同一套 React Tooltip 显示名称。
- 顶栏不得向正文加入文本节点（标签、按钮文字、标签间的换行都不行）：引用与批注按正文文本偏移定位，多出的文字会让表格之后已有的批注错位。
- 回复生成中按钮 `visibility: hidden`，保留位置，生成结束后出现时顶栏不跳。行为与导出规则见 `docs/features/chat-table-export.md`。

### 对话流里的过程记录

对话流里凡是「过程」性质的内容——模型之间、模型与宿主之间的往来（工具调用、子 Agent 的启动与回报、Orchestrator 的交接、压缩与重试之类）——一律画成轨迹行：`.transcript-row` 的一行次级色文字，默认收起，有详情时行尾带 `.transcript-disclosure`，点开在 `.transcript-item-details` 里看。不为它们新造带边框、底色或圆角的卡片与胶囊，也不默认铺开全文。卡片外壳只留给要用户看或操作的内容：最终产出（交付的文件、可视化）、等用户决定的事项（审批、提问）与回答下方的摘要卡片。新增一种对话流元素时先按这条归类；确实两边都不合适，先在本文档补一种形态再动手。

### 轨迹里的子 Agent

子 Agent 的启动、回报与结束都是执行轨迹里的普通一行，和读文件、跑命令同一套 `.transcript-row`，参与活动分组（规则见 `docs/features/chat-activity-groups.md`），不用带边框的记录卡。

- **启动**（成功的 `subagent`、`subagent_fork`）：行首 `IconRobotFace`（`.transcript-row-icon`，也是这一类在组头的图标），标题是委派描述（`.transcript-row-title`），行尾常显子 Agent 的状态：圆点加 `text-xs` 次级色文字，进行中是 `bg-success` 圆点。状态块按基线排、圆点 `self-center`，让文字与标题同一基线。状态取子 Agent 自己的，不取委派调用的。整行是 `.transcript-row-button`，点开子 Agent 的会话面板，`title` 是「查看子 Agent …」；不画展开箭头。还不知道子会话时（委派调用还在跑）是不能点的静态行。失败的委派按普通工具行显示错误。
- **回报与结束**：同样的图标与行，标题「子 Agent「…」发来消息」「子 Agent「…」已结束」。回报有正文，是带 `.transcript-disclosure` 的按钮行，展开后正文放在 `.transcript-item-details` 里的 `.transcript-detail-prose`；结束没有正文，是静态行。
- 回复下方不画子 Agent 胶囊；汇总在摘要卡片的「子 Agent」里。

### 工具卡片的结果框（动态工具）

- 动态工具（浏览器、自动化工具、旧对话里的历史调用）展开后只显示结果，不显示原工具名与参数；没有结果时卡片不能展开。
- 每段文字结果一个 `.transcript-tool-result` 等宽框：单个框限高 `--transcript-tool-result-max-height`，超出在框内滚动；多段内容各自一个框、各自限高。结果按纯文本显示，不渲染 Markdown 或 HTML。
- 结果原文最外层是给模型看的不可信边界包装（`<external_browser-…:随机串>` … 同名闭合标记）时，卡片里去掉这一层、只显示里面的内容（仍是纯文本）；只去最外一层，不是这种包装的文本一字不改。
- 出错时同一个框加 `.is-error`：描边消费 `--transcript-tool-result-error-border`（由 `destructive` 混出，深浅主题各算一次），文字消费 `--transcript-error-foreground`；显示结果原文（含错误码），不另做翻译。
- 超长结果只显示前一段，框下方用 `.transcript-detail-empty` 的次级文字注明已截断（文案走 `chat.tool.resultTruncated`）。
- 图片结果限高同样消费 `--transcript-tool-result-max-height`（两处不各写数值）：浏览器截图（`browser_screenshot`）与其他过程工具一样折在执行轨迹里，展开该条调用后在结果区经 `MessageImage` 显示（支持灯箱预览与下载，仅接受 `data:image/` 与宿主截图附件，远程地址直接忽略）；其他动态工具返回的图片用 `.transcript-tool-result-image` 缩略图，远程地址转为待确认链接。

### 附件缩略图与图片灯箱

- 纯图片附件使用 `size-20`（80px），图片与普通文件混排时使用 `size-[54px]`；普通文件卡片同步为 54px 高。图片卡片必须保持不可收缩的正方形，输入框草稿与已发送消息使用同一尺寸规则。
- `send_file` 结果的说明用 `text-sm text-muted-foreground`，图片限高消费 `--transcript-tool-result-max-height`。非图片、超限或解码失败的图片显示 `rounded-surface border border-border/70 bg-background px-3 py-3` 文件卡片：36px 图标槽、文件名与格式化大小，以及并列的默认应用/文件夹操作。主体按钮与两个系统操作按钮保持同级，系统操作不触发预览；图标按钮用标准 28px 档、tooltip 和国际化名称。已删除文件在原位置保留缺失说明，不显示裂图或可用操作。
- 输入框草稿附件列表与输入框上、左边缘保持 12px inset；附件列表组件必须把调用方的布局 class 透传到可见列表根节点。
- 历史消息编辑框只编辑正文及其可编辑的结构化文本，不在编辑框内部展示附件列表、附件选择入口或附件删除入口；原消息的附件列表仍以只读形式保留在编辑框上方，重新发送时作为只读载荷原样保留，不允许借编辑消息增删附件。
- 文件拖拽始终归属底部主输入框，即使历史消息编辑框已展开，也不得改变 drop target；拖拽激活态覆盖整个对话工作区，以表达全区域均可释放，但不得覆盖左侧导航栏或已展开的右侧边栏。
- 对话里的图（浏览器截图、读图预览、已发消息的图片附件缩略图）可拖进底部主输入框成为图片附件：与文件拖拽不同，只有落在输入框卡片上才算，落点是整张卡片（含附件行与工具栏）；拖到卡片上方时卡片画 1px 内描边（`--primary` 40%，与文件拖放遮罩的 `border-primary/40` 同色），进出即时切换、不做过渡，不另加遮罩或文案。输入框里待发送的附件缩略图不可拖动；历史消息编辑框拖入图片一律忽略。其余非文件内容拖进编辑区只在落点插入纯文字，不插图片或带格式的 HTML。
- 图片灯箱使用覆盖内容区的全屏层，不使用白色大卡片；对齐 Claude Code，两个主题都是深色遮罩 `--lightbox-backdrop`（黑色 80%，经 `DialogContent` 的 `overlayClassName` 换掉 `--dialog-overlay`），图片圆角 `--lightbox-image-radius`（8px）、不加外框与投影。macOS 窗口左上角至少保留 112px × 52px 的无控件区域，避免遮挡红绿灯。点击图片及工具控件以外的空白遮罩区域关闭灯箱（放大后按住拖拽平移的松手操作不触发关闭）。
- 关闭、下载、翻页与缩放必须使用标准图标按钮并提供国际化无障碍名称。控件压在深色遮罩上，一律用 ghost 按钮加 `.lightbox-control`（字色 `--lightbox-fg`，悬停换 `--lightbox-control-hover-bg` 底与白字，不过渡）。右上角是下载与关闭（`icon-sm`）；底栏高 56px 分三列：左侧是图片说明（`DialogTitle`，`text-sm` `--lightbox-fg`，单行截断，画廊里写翻到的那张），中间多图时是「‹ 第 N 项，共 M 项 ›」（`common.lightbox.position`，`icon-xs` 翻页），右侧是缩放（`−`、百分比、`+`）。底栏本身不接指针，空白处的点击照常关闭灯箱。
- 图片初始按可视区域等比适配，放大后允许双向滚动和按住拖拽平移，拖拽时使用抓手光标，不裁切掉无法访问的区域；切换图片时恢复适配比例。

### 会话产物卡与打开方式

- 助手本轮新增 `.html` / `.htm` 网站，或 `.doc` / `.docx` / `.xls` / `.xlsx` / `.ppt` / `.pptx` / `.pdf` 文档，且文件仍存在时，在正文与报告之后、改动总结卡之前展示产物卡；普通编辑、删除、改名以及流式中的未完成文件不触发。网站标题优先读取 HTML `<title>`，空标题或无法读取正文时回退文件名；文档直接使用文件名，不为了取标题去解析二进制。卡片由本轮文件净变化派生，不把展示字段重复写进消息持久化数据。
- 所有产物类型共用同一个展示条组件 `chat/Outputs.tsx`，禁止按类型复制卡片外壳。卡片沿用会话总结卡的 `rounded-surface border border-border/70 bg-background` 表面，不另造阴影。单行采用 `px-3 py-3`，左侧保留 36px 图标槽位但**不画底座**：槽位只做居中（`flex size-9 items-center justify-center`），`size-4` 的类型图标不套 `rounded-2xl bg-muted`——一张卡只有一个产物，那块色块不携带信息；槽位本身必须留着，否则图标会贴到卡片边框上，标题基准线也会跟着左移。中间按 `text-sm font-medium` 标题与 `text-xs text-muted-foreground` 类型名上下排列，右侧使用 `Button variant="outline" size="xs"` 的“打开方式”下拉；标题可截断，操作区不可收缩。
- 类型差异只允许体现在图标字形、类型名文案与“打开方式”候选列表三处：图标统一使用 `text-primary`，不按 Office 品牌色另建调色板；类型名与卡片 `aria-label` 走 `generatedArtifact.*` 国际化键。右侧下拉由调用方通过 `action` 插槽注入，卡片本身不感知打开通道。
- 文档的“打开方式”列出系统为该扩展名注册的全部应用（Office、WPS、Pages、预览、PDF 阅读器等），不套用网站那套“必须同时注册 HTML 与 HTTP(S)”的浏览器筛选；两条通道的候选人群由后端分别裁决，前端不得互相顶替。文档的加载、失败、空态与错误文案使用独立的 `documentOpen.*` 键，不复用面向浏览器的 `webOpen.*` 文案。
- “打开方式”只列出同时向系统注册 HTML 文件、HTTP 与 HTTPS 处理能力的浏览器，使用浏览器 bundle 图标与本地化显示名；编辑器、IDE、办公、笔记以及 ChatGPT/Codex 等非浏览器应用不得出现。浏览器项为单行菜单档位。内置预览作为同一目标模型的保留类型，在内置浏览器可用前不展示不可点击的占位项。浏览器发现中的加载、失败、空态放在同一菜单或对话框内，不用 toast 替代必要状态。
- Markdown HTTP(S) 超链接继续先经过可信性确认，但确认框必须同时提供浏览器选择：网址保持可复制、可换行的只读详情，兼容浏览器以整行单选项排列，默认选中系统默认 HTTPS 浏览器，底部仍按“取消 / 打开”顺序。浏览器列表高度上限取 288px 与视口高度 40% 的较小值，超出后只滚动列表内部；列表尚未就绪或当前选择失效时禁用“打开”，不得悄悄绕回其他浏览器。
- 外部浏览器调用只传稳定 bundle id；后端必须针对当前资源重新校验该 bundle id 同时具备上述三类处理能力且未被显式排除，再交给 LaunchServices 打开。禁止接受前端传入的应用可执行路径，也不得把 HTML 内容嵌入不受控的 `data:` URL 交给外部应用。

### 聊天结果入口卡片

- 助手通过 Automation 工具成功创建、查看或更新任务后，在回复正文之后展示当前仍存在的任务入口；`chat_create` 成功后同样展示新建普通聊天的入口。两类入口都按 ID 去重，目标删除后不再渲染，失败结果不展示。
- 卡片统一沿用网站产物卡的 `rounded-surface border border-border/70 bg-background` 表面，不加图标、状态徽章或额外阴影。单行采用 `px-3 py-3`，标题使用 `text-sm font-medium` 并单行截断，右侧操作不可收缩。
- Automation 卡片在标题下增加 `text-xs text-muted-foreground` 的运行频率，右侧“打开”使用 `Button variant="outline" size="xs"`；可访问名称包含任务标题，点击后复用共享右栏任务编辑器。
- 新聊天卡片只显示聊天当前标题，右侧同样使用 `Button variant="outline" size="xs"` 的“打开聊天”；可访问名称包含聊天标题。点击后先恢复已归档聊天，再复用普通聊天导航与未读清理，不在创建或渲染时自动切换聊天。
- Automation ID、Session ID、Project ID、Thread ID 与 Turn ID 仅用于客户端内部定位，不得出现在卡片、可访问文本、助手回复或工具展开详情中；Automation 工具详情保留名称等可理解参数并递归移除这些内部字段。

---

## 三、Transcript 活动记录与 Agent 交互卡片

- 两段正文之间连续两步及以上的工具调用折成一个任务组（规则与摘要分类见 `docs/features/chat-activity-groups.md`），收起的组头是一行摘要，避免连续工具调用刷屏；可展开项仅在文字末尾保留折叠箭头。
- 每个工具条目、任务组、思考、浏览器活动与上下文压缩的行首放一个 `.transcript-row-icon` 图标（14px，Tabler 线性图标，继承行文字色，按文字所在的行框居中，不按整行的最小高度居中，否则会比文字低约 1px），按工具种类区分；图标与 Transcript 行组件放在一起统一映射，不在各处另选。运行中换成转圈的 `IconLoader2`，失败的图标消费 `--transcript-error-foreground`，被中止的命令换成 `IconPlayerStop`；图标始终 `aria-hidden`，状态由文字或读屏文字表达。
- 行容器统一使用 `.transcript-row`，任务组使用 `.transcript-group-row`，普通条目使用 `.transcript-item-row`；不要在组件模板中重复拼装字号、颜色、间距、hover 和 focus 样式。
- 任务组展开后不画贯穿整个列表的父级竖线，子项目与任务组标题保持相同左边界，不缩进、不缩小字号；竖线仅用于单个条目的正文/输出详情。
- 展开内容统一使用 `.transcript-detail-list` / `.transcript-item-details`；每个条目的详情都保留同一条短竖向轨道和相同 inset，不得让命令、diff 或结构化结果绕过该层级。
- 详情内容按语义复用公共类：自然语言使用 `.transcript-detail-prose`，普通文本使用 `.transcript-detail-text`，结构化内容使用 `.transcript-detail-card` + `.transcript-detail-section`，标签、预格式化内容、错误与空状态分别使用 `.transcript-detail-label`、`.transcript-detail-pre`、`.transcript-detail-error`、`.transcript-detail-empty`。命令输出与 diff 只在公共卡片之上增加 `.transcript-command-detail`、`.transcript-diff-card` 变体，不得各自重复定义 surface、边框、圆角和正文颜色。
- 详情排版固定分为三档：思考与待办清单等长文使用 `text-sm`，普通工具说明使用 `text-xs`，命令、JSON 与 diff 使用 `text-2xs` 等宽字体；同档内容必须继承 Transcript 详情 token，不在模板内散落字号、margin、边框和背景 utility。
- 任务组标题与普通条目保持同一字号、字重和文字色，不得使用持续可见的胶囊底色。收起的组头汇总实际活动数量，按需求文档的固定分类顺序排列、用本地化分隔符连接，只列出现过的类别，不按事件到达顺序堆叠；放不下时行尾省略。英文各段写成小写，句首字母由 `.transcript-row-title.is-sentence` 统一大写，不为句首另备一份文案。回复生成中、位于轨迹末尾的组头改为显示正在执行的那一步（沿用该条目的行内容），整行加 `.is-running`。
- 行 hover 只使用统一的 hover 文字 token，不显示背景色，并保留软聚焦环；静态不可点击行没有 hover 状态。右侧折叠箭头默认隐藏，仅在整行 hover 或键盘聚焦时显示，避免常驻箭头形成视觉噪声。
- 工具调用显式提供展示标题时，主行优先使用自然语言标题（沿用 `.transcript-row-title`，不加等宽字体）；有标题时不显示「已运行 / 已读取 / 读取失败」等固定文字前缀：成功和失败均使用普通标题样式，状态只体现在行首图标上（见上文）；错误原因与命令退出码在展开详情中展示，运行中、失败与中止状态保留屏幕阅读器文本。展开后使用现有详情轨道展示完整命令、脚本或原操作信息，命令与脚本保留原始换行，输入参数与输出维持原有展示。无标题时保持原展示与折叠行为。有标题的浏览器调用逐条展示，不并进「已使用…浏览器」那一步。
- Transcript 行内的路径使用 `FilePathLabel tone="inherit"`，目录与文件名都继承当前行文字色；不得在同一行混用浅灰目录和高对比纯黑文件名。增删统计继续使用 `success` / `destructive` 状态色。`read` 与 `read_image` 条目直接在行内展示「已读取 / 正在读取 / 读取失败」与文件路径；文本 `read` 可用的行数范围作为带中点分隔的本地化元信息（如“· 第 1–80 行”），信息完整时不再提供展开层级，不得把孤立的“行 1-80”硬拼到路径后；该元信息走 `.transcript-row-meta`，默认 `opacity: 0`、仅在整行 hover / 键盘聚焦时显现，且始终保留布局位置，不做过渡。`read_image` 展开后直接显示结果图片，不回显给模型看的 XML 路径包装。
- **轨迹右侧图片缩略图**：Agent 读取图片（`read_image`、带图片结果的工具调用、旧会话图片 `read`）或进行截图（`browser_screenshot`、返回内联 `data:image/` 的动态工具）时，在收起的轨迹行右侧贴边展示 `.transcript-thumbs` 缩略图条，左侧文字与右侧缩略图由 `.transcript-row-host` 同行排布、左侧超长自动省略，不把折叠箭头推到最右侧。
  - 仅出现在轨迹内部的收起行，「用时 xx / 已处理」整轮折叠头不展示缩略图：任务组（含浏览器子组）收起时显示在组头右侧；任务组展开后下移至对应的工具步骤行右侧；该步骤自身展开详情（已在下方展示大图）时行右侧不再重复放缩略图。任务组头汇总多步图片时按图片源去重。
  - 几何与交互统一消费 `--transcript-thumb-*` token：单张横版圆角矩形（`--transcript-thumb-width: 2.25rem` × `--transcript-thumb-height: 1.375rem`，与行最小高度一致；圆角 `--transcript-thumb-radius`，`1px` `--transcript-thumb-border` 细描边，`object-cover` 居中裁切）。多张图片横向并排（横向间距 `--transcript-thumbs-gap: 0.375rem`），缩略图条上下各留 `calc(var(--transcript-thumbs-gap) / 2)` 内边距，使相邻步骤行同时带缩略图时纵向也保持 `0.375rem` 间隔、互不紧贴。单行最多显示 4 张，超出时在第 4 张叠显示 `+N`（`text-3xs tabular-nums`）；点击任意缩略图直接打开全屏灯箱画廊（包含全部可用图片），不切换所在行的展开状态。指针是放大镜（`.image-zoom-in`，所有能点开灯箱的图片相同；全局 `cursor: default !important` 会盖掉 `cursor-*` 工具类，所以用这个连子元素一起覆盖的公共类）；悬停 300ms 后在缩略图上方右对齐浮出预览卡（`HoverCard`，宽 `--image-peek-width` 20rem，图铺满卡宽、最高 `--image-peek-max-height` 15rem 居中，下面一行 `text-sm` 单行说明，同灯箱说明），对齐 Claude Code。预览卡不接指针、只响应指针悬停（键盘聚焦不弹，关灯箱后焦点回到缩略图也不弹），点开灯箱或开始拖动时收起。未加载完成或已失效的附件不占空间；hover 描边直接切换为 `--transcript-thumb-hover-border`，不做颜色过渡，聚焦环走 `soft-ring focus-visible:soft-ring-active`。
- 任务组标题和已完成普通条目必须使用同一基础文字色：`--transcript-item-foreground` 直接引用 `--transcript-row-foreground`。运行中条目使用更淡的 `--transcript-running-foreground`；这些颜色从 `muted-foreground` 与透明色混合，确保确实能低于基础 muted 对比度。hover 可适度加深，但不得跳到纯 `foreground`。运行中与失败状态使用 `.is-running`、`.is-error` 语义 class，颜色、间距、圆角和层级线全部由 `--transcript-*` token 管理，明暗主题不得在组件内单独分支。

---

## 七、Agent 运行交互卡片

- React 迁移版复用相同的 `.agent-interaction-*` 类与 token，由 `react/chat/AgentInteractionCard.tsx` 统一提供标题、内容和 footer；变体只填插槽。队列与未提交答案由应用实例持有，切换会话或设置后恢复原答题进度。全局 Enter 仅作用于当前可见审批卡，输入框、提问输入、按钮或菜单正在处理键盘时不得触发审批。
- Agent 运行期间的审批申请与模型提问共用输入框上方的交互卡片，不另起视觉体系；结构必须复用 `chat/AgentInteractionCard.tsx`，固定为标题栏、内容区、底部操作栏三层。变体只负责提供标题图标、正文内容、导航和操作，不得各自重复卡片背景、圆角、阴影、padding、分隔线与动效。
- 交互卡片以“命令执行申请”的紧凑层级为基准：标题使用 `text-sm font-semibold`，说明与选项描述使用 `text-xs`，代码/结构化参数使用等宽 `text-xs`；命令与结构化参数可以使用 `rounded-surface-inner`、边框和低对比 `--agent-interaction-content-surface`，但“原因”等简短说明必须保持无边框、无背景的内联信息，避免一张卡片内堆叠内容框。
- 公共视觉类统一使用 `.agent-interaction-*` 前缀；卡片、标题、正文、元信息、内容面板、选项、选择标记、导航与 footer 必须消费 `--agent-interaction-*` token。组件模板只保留变体状态 class（如 `.is-selected`、`.is-highlighted`），不得重新拼装同语义的颜色、间距和边框 utility。
- 底部操作栏与内容区之间不使用分割线或独立背景，仅通过统一的顶部留白维持层级，避免卡片被切成上下两块。审批卡的拒绝/次级操作在前，推荐操作在后；推荐操作有更多允许范围时使用同一套分裂按钮。模型提问同样按“继续讨论 → 下一题/确认答案”的次级到主操作顺序排列：多题答题阶段的非末题显示“下一题”，末题、单题与答案复核页显示“确认答案”，保持所有变体底部操作的方向和对齐一致。
- 模型提问卡在答题阶段直接以当前问题的 `header` 作为卡片标题，不再显示泛化的“模型提问”；问题 `question` 作为 `text-sm` 常规正文置于选项前。进入多题答案复核阶段时，卡片标题才切换为本地化的复核标题。问题带补充说明（`detail`，如待审批的计划全文）时，以 Markdown 放在问题与选项之间的内容面板（`.agent-interaction-panel`）里，面板内部滚动（`.agent-interaction-markdown` 只加内边距），不另起卡片。
- 选项与答案复核行统一使用整行点击目标、`rounded-surface-inner`、软聚焦环和同一 selected surface；单选使用编号标记，多选与已添加答案使用勾选标记。手动输入行继承同一几何尺寸，仅在输入活跃时切换边框与背景，不创建另一套输入卡片样式；铅笔属于辅助提示，图标应低于选项标记中的勾选图标权重。
- 选项与复核行放在有 `max-height` 的滚动列里，行本身不得参与压缩（`flex-shrink: 0`）：否则列会把每行压到 `min-height`，标题 + 说明两行溢出到内边距外，行与行粘连、hover 与选中底色也盖不住文字。行高由内容决定，超出部分交给滚动区。
- 行内是标题 + 说明两行时，编号标记与行尾操作（复核行的「修改」）对齐首行标题，不按整行垂直居中——居中会让编号落在两行之间，读起来像说明的序号。单行行内两种对齐结果相同，改动时不要为此另加分支。
- 元信息行里的长网址（浏览器站点卡、上传卡的完整网址）默认截断成 `--agent-interaction-url-max-lines`（3）行，下方给「展开 / 收起」按钮，按钮带说明完整用途的 `aria-label`；网址短到在任何卡片宽度下都不会超过这个行数时不给按钮。展开后显示完整网址、仍可选择复制，不改用内容面板。
- 长命令、长选项和多题复核可以在各自内容区内部滚动，但交互卡片外层只负责队列切换与最高 `60vh` 的安全滚动；不得让卡片横向撑开输入区。
- 卡片切换与题目翻页统一使用 `--agent-interaction-motion-duration` / `--agent-interaction-motion-ease`；选项 hover 与选中的变色直接切换,不做过渡（见「二、颜色 / hover 变色不做过渡」）。开启“减少动态效果”时必须禁用位移与缩放动画。

---

## 四、Diff、选中浮层、引用与批注

### Diff 横向滚动

- Review diff 源码与单列行号统一使用 `text-xs leading-[1.125rem]`：12px 字号配 18px 行高（1.5 倍）
  在长行代码里最耐读，20px 行高配 12px 字号会显得过于松散。**行高与评论 `+` 的边长必须严格相等**：
  按钮是 `absolute top-0` 贴着行盒顶部的正方形，比行高大就会撑出行、hover 时整行跳动，比行高小
  就得改成垂直居中、失去与代码行的基线关系。两者当前都取 `1.125rem`（`size-5`/`leading-5` 同为
  `1.25rem`，这是同一梯级往下一档），改动时必须同时改、且用同一单位。仍然不能为了紧凑退回 9–11px
  字号。禁止再用分别求值的 `ch` 同时控制两个元素，否则原生 button 与源码行的字体度量差异会再次
  造成尺寸不等；行号 gutter 的 `calc(Nch + 1.5rem)` 只作用于 gutter 自身，随字号自然收窄，
  不参与按钮尺寸；
  多行源码的入口贴首行顶部，不能按整块高度居中后漂到中间行。行号 gutter
  最少按四位数加 1.5rem 留白，右侧使用语义分隔线；正文从分隔线后留 `pl-2`，长行换行时保持同一
  正文起点。评论入口右缘与带 `pr-2` 的行号文字右缘对齐并覆盖末两位，不能按 gutter 边框定位后
  只遮住末位；不在加宽后重新居中漂移或隐藏整个行号。
- 关闭自动换行时，diff 使用自身的横向滚动区，不得让整个右侧栏横向溢出。
- 所有 diff 行必须放进同一个 `w-max min-w-full` 内容轨道；代码正文使用 `shrink-0 whitespace-pre` 撑开轨道，每一行使用 `w-full min-w-max` 贡献自身固有宽度并共享最长行宽度，确保增删背景滚动到最右侧仍完整铺满。

### 文件差异悬浮预览

- 总结卡等紧凑文件列表可以在文件路径 hover 或键盘聚焦时展示只读 diff 预览；仅路径文字作为触发区，不得让整行经过时频繁弹出。
- 总结卡中的预览以当前 hover/聚焦的文件行为定位锚点并水平居中；文件行横跨总结卡，因此浮层宽度默认比卡片左右各收 12px，同时受 48rem 上限与视口碰撞边距约束。不得以整张卡片的底边决定垂直位置，也不得以路径文字的宽度决定浮层几何。
- 浮层默认显示在路径下方，空间不足时由定位组件自动翻转到上方；鼠标必须能从路径移入浮层且不关闭，宽高受当前视口约束，内容过长时在浮层内部滚动并阻止滚轮穿透到底层页面。纵向与横向滚动条始终显示细 thumb，不沿用普通页面滚动区的默认隐藏策略。
- 预览复用 `InlineDiff` 的解析、语法着色和增删色，不另写简化 diff 渲染器；浮层使用实色 `popover` 背景，避免下方高对比代码透出干扰阅读。

---

### 文本选中浮层

对话流、文件预览等可选中文本的区域，在用户完成选中后于选区附近浮出操作条（引用、送去 side chat 等）。这是唯一允许自制浮层的场景——它没有固定 trigger 元素，锚点是运行时的 Range 矩形，`dropdown-menu` / `hover-card` 的 trigger 模型无法表达。

- 锚点固定为**选中文字的开头**（`getClientRects()[0]`）：浮层左缘对齐选区起点，默认浮在其**上方** 8px，上方空间不足时翻到同一处下方。不得用选区末端或包围盒——那样浮层位置会随选区长度、行数伸缩而跑动，也可能压住选中的文字；更不得以消息气泡或容器边界定位。
- 主对话浮层的横向碰撞边界使用主输入框的实际左右边界（与消息列同宽），不得只按窗口边缘钳制；锚点靠近列边缘时允许水平内移，但浮层整体不得越过输入框宽度。
- 浮层尺寸参与「上方是否放得下」的判断，因此必须先以 `visibility: hidden` 渲染一帧量到宽高，再定位显形；用 0 作初值会先摆错位置再跳一次。
- 视觉复用菜单档位：`rounded-md` + `--popover-shadow` + `.popover-card`，操作项使用 `text-xs`，高度 28px，水平 `px-2`，多项之间用 1px 分隔线而非间距。
- 只在选区非空且落在允许区域内时出现；选区清空或按 Esc 时立即消失。对话消息列表滚动时保留已捕获 Range，按动画帧节流重算 viewport 锚点；锚点滚出消息视口时只隐藏，滚回后恢复。滚动事件不得直接清空结构化选区，也不得在一帧内重复强制布局。
- Esc 依次交给当前弹层、局部编辑/可见选区，最后才是可见且聚焦的流式会话。第一次停止键只显示已有 `chat.view.escToStop` 提示，1.5 秒内再按才停止；提示位于所属 composer 上方，沿用圆角胶囊、border/background 与 `text-xs`，无指针命中。关闭局部目标、切换会话/焦点、隐藏聊天、失焦或流结束均复位。Dialog、菜单、Popover、HoverCard 的公共 Content 标记自身的打开状态，tooltip 不占用停止键；不依赖底层 Radix 的内部 DOM 属性。
- **布局变化必须重新贴合，不能隐藏**：侧栏展开/收起、分栏拖动、窗口缩放都会让文字重排，此时选区仍在，是应用把内容从用户脚下挪走，浮层跟着走才对，消失会像 bug。侧栏这类同窗口内的宽度变化不触发 `window resize`，只能靠容器上的 `ResizeObserver` 感知。重排后若选区已滚出容器可视范围则隐藏，否则浮层会飘在容器外。
- 触发方式限定为 `pointerup` 与键盘选中结束，不监听 `selectionchange` 的中间态——拖选过程中浮层不得跟着鼠标闪动。同时必须在 `pointerdown` 时先清空：浏览器在按下那一刻就收掉了旧选区，等到抬起才更新会让浮层在整个拖选过程中悬在原处，而它指向的内容已经不存在。
- 浮层自身的 `pointerdown` / `pointerup` 都要跳过上述判定，否则点按操作项会误清或误闪。
- 浮层自身不可被选中（`select-none`），且点击浮层不清除选区，否则操作执行时选区已丢失。
- 消息正文中的原生 Selection 与引用激活态使用同一档 40% `primary` 蓝底。支持 CSS Custom
  Highlight 时，应把合法的同段消息选区拆成逐 Text fragment 的 Range 绘制，并隐藏该范围的原生
  Selection 底色；隐藏规则必须同时覆盖正文根及段落、列表、表格等全部富文本后代，使跨块选中
  只贴合实际文字；不得为此包裹或改写 Markdown DOM。
  不支持 Custom Highlight 的环境保留同色原生 Selection 作为降级。
- 每个操作项必须有可访问名称。主对话浮层使用消息区内的稳定 fixed 宿主节点，消息工作区祖先不得设置会改变 fixed containing block 的 `transform` / `contain`；坐标直接使用 Range 的 viewport 矩形，不做固定偏移补偿。层级固定为“消息内容 < 引用浮层 < 主输入框”，重叠时由输入框遮挡。Portal 目标必须先稳定存在，不能在 React 渲染过程中创建或移除目标。侧栏、文件预览等独立区域已有的通用浮层继续使用稳定的 body Portal 与 viewport 坐标，不随主对话实现回退。

### 引用 pill

引用在输入框内呈现为 pill 或聚合 chip，代表结构化载荷而非纯文本。

- pill 使用 `rounded-md bg-muted px-1.5 py-0.5 text-2xs`，与快捷键提示同档但用方角以区分「可删除的内容块」与「静态提示」；前置 10px 引号图标标明这是引用而非附件。
- 整文件 pointer pill 显示文件名；消息类逐条 pill 显示**内容摘录**，不用「引用回答」这类泛化标签——同一条消息里选不同段落时，泛化标签无法区分是哪一段。摘录压平换行并限长，宽度上限 `18rem`，超出用 `truncate`。普通文件文字选区使用下述聚合 chip，不在界面展示路径和行号。
- 有内容的 pill 必须支持 hover 展开全文（走 `ui/tooltip`，`whitespace-pre-wrap` 保留原始换行，过长截断而不让 tooltip 变成滚动容器）。整文件指针类引用没有内容可展开，不套 tooltip。
- 删除按钮为 hover/聚焦时显现的 12px 图标，常态隐藏，避免多个 pill 排列时形成噪声。已发送消息里的 pill 只读，不显示删除按钮。
- pill 在主输入框与 side chat composer 中必须是同一组件，不得各自实现。

普通文件查看器的文字选区对齐 Codex 的聚合形态，不与整文件指针共用逐条 pill：

- 只在具备可靠源码行映射的普通文本/源码视图显示“引用”浮层；Markdown 预览不根据
  渲染后 DOM 猜测源码行号。浮层使用稳定的 body Portal、fixed viewport 坐标，并沿用上节的
  Range 锚点、滚动跟随和越界隐藏规则；文件选区浮层使用不透明 `popover` 实色背景与 popover
  阴影，不使用玻璃透明效果。
- 同一次拖选生成一个独立的文件 snapshot；同一文件的不连续选区不得合并。结构化数据内部保留
  完整选中文本、文件路径、起止行与添加顺序，展示层不得反过来裁剪或改写模型载荷。
- composer 将全部文件选区聚合为单个 `h-7 rounded-lg` 数量 chip，文案为本地化的“X 个已选
  文本”；数量按选区片段而非文件数计算。chip 的全部删除入口与对话 annotation 数量 chip 一致。
- 聚合 chip 的 tooltip 仅按添加顺序展示每项文本，不展示路径、文件名或行号；整体最大宽度为
  `24rem`，原始换行压平为普通空白后自然折行，单项最多展示三行，超出第三行才省略。条目使用
  普通 16px 换行行高与上下各 2px 内边距，使项目间距只比自然换行略大；可删除态为每行右侧按钮
  永久保留横向布局空间，但按钮必须脱离纵向排版，不能以 24px 点击区撑高单行条目，并与首行
  16px 行盒垂直居中；仅在该行 hover、
  focus-within 或按钮键盘聚焦时显现；已发送消息中的 tooltip 只读。

### 对话编号 annotation

对话消息片段进入 composer 后使用编号 annotation，而不是继续平铺 message reference pill。
同一份结构化 references 派生输入框缩略态、详情态和消息正文标注，序号只按当前数组顺序计算，
不得写回持久化身份。

- composer 中多条消息 annotation 聚合成一个数量 chip：`h-7 rounded-lg border border-border/70
  bg-background px-2 text-xs font-medium`，使用 14px 评论图标和本地化数量文案；附件、Skill
  与非消息引用不计入数量。可删除态在 chip hover 或键盘 focus 时显示右侧 20px 描边圆形删除
  按钮，用于一次移除全部消息 annotation；chip 不为它预留宽度，按钮前方使用从透明到
  `background` 的遮罩让数量文案尾部渐隐，按钮自身以 150ms opacity 渐显。
- chip 的 hover 与键盘 focus 共用 `ui/tooltip` 详情；该实例必须允许鼠标移入内容，保证删除入口
  可操作。详情按编号纵向排列，使用 `max-h-72 overflow-y-auto` 限制最大高度；
  每项字段与内容使用 `text-xs break-words`：原始硬换行按普通空白衔接，不保留强制换行、不截断，
  超过浮层宽度时自然折行；条目之间以 `border/60` 分隔。单条删除使用
  `Button size="icon-2xs" variant="ghost"` 并始终保留布局空间，仅在该行 hover 或键盘 focus
  时渐显；编号、摘录与删除按钮统一顶部对齐，删除 hover 只把图标从灰色变为前景色，不显示
  圆形底色。不得另造密集图标按钮规格。
- 消息正文默认只显示带左下尾巴的 18px `primary` 聊天气泡编号；圆身与尾巴必须来自同一个矢量
  轮廓，不得用两个伪元素拼接。不显示选区浅底；hover 或键盘 focus 时气泡放大为 22px，但不
  展开选区。点击或键盘激活编号后保持 22px，并显示 40% `primary` 透明度的选区蓝底，原文字色
  保持不变。同一消息列表同时只激活一个编号；再次激活同一
  编号或点击编号外任意位置收起，点击其他编号直接切换；删除引用或切换会话也必须清理激活态。
  编号浮在选区末端上方，不参与正文换行和复制文本，也不得扩大原生 Selection 的结构化 snapshot。
  激活与收起只切换既有 marker 的状态 class，不得重建 marker DOM；放大和缩小必须使用同一段
  150ms 过渡，避免点击空白处时直接跳回默认尺寸。
  若选区末端位于超链接内，编号仍只承担 annotation 交互；其 hover/focus 不得触发链接 tooltip，
  从链接文字移入编号时必须关闭已经展开的链接 tooltip。
  激活态始终按持久化范围覆盖到的实际 Text fragment 精确高亮，包括完整覆盖的段落、标题、
  代码块和表格单元格；不得给块级元素或整个单元格铺底。换行后的每段蓝底只贴合文字宽度，
  保留 Markdown 布局自身的列间距、行间距和空白。markdown-it 生成的块间纯换行节点不得着色
  或承载编号，避免空白铺色和编号落到表格外。
- 高亮与编号必须由捕获时持久化的连续正文锚点重建；禁止按 snapshot 文本搜索正文或依赖
  当前原生 Selection。滚动、消息重排、App 重启和编辑重发后使用同一锚点重新投影。
- 删除任意 annotation 后，数量、详情顺序和正文编号必须同步连续重排；当前来源正文暂未渲染时，
  composer references 仍是权威数据，不得因此删除或改写 annotation。

### 对话 annotation 评论卡

对话编号 annotation 可附带一条用户评论。评论卡是对当前结构化 reference 的临时编辑界面，
从正文编号或 composer 详情中的编辑入口打开；两处必须读写同一条 reference，不能另存评论副本。

- 所有评论浮层锚定来源正文编号，默认从编号右下方展开；横向空间不足时沿主消息区边界内移，纵向
  空间不足时保持当前展开方向并连续位移，禁止上下翻转造成滚动中的位置跳变。碰撞边界必须扣除
  主 composer 的实际高度，不能等卡片进入输入框后才把它视为空间不足；横向合法空间必须使用
  主消息区常驻 Portal 宿主的实际边界，明确扣除右侧边栏，不能只按整个 window viewport 判断。
  使用消息区内随组件常驻的本地 Portal target 与 viewport 坐标，不动态创建、
  移除或切换 Teleport target。点击卡外、按 Esc、切换会话或
  annotation 被删除时关闭，取消只丢弃卡片内草稿。从 composer annotation 详情点击编辑时，先将
  消息列表滚动到冻结选区和编号，再在该编号旁打开完整编辑卡，不得把编辑卡留在数量 chip 旁。
  评论卡与引用浮层同为 `z-index: 15`，必须低于 `z-index: 20` 的主 composer；极端碰撞时由输入框
  实色表面遮挡，不得使用通用弹层的 `z-50` 或跨出聊天层叠上下文越过 composer。
- 任一来源选中文字开始进入 composer 的遮挡区域时，对应编号都必须隐藏；文字从消息视口顶部
  完全离开时也进入脱锚态。当前快速卡或完整编辑卡从正文 marker 脱锚后，横坐标必须保持与非固定
  状态一致：从顶部离开就固定在消息视口顶部并向下展开，从底部离开或进入 composer 就固定在
  composer 上方并向上展开。继续滚动时卡片不得再随正文移动；来源文字重新进入相应可见边界后，
  恢复编号和正文 marker 跟随。脱锚只切换稳定 anchor、展开方向和 marker 可见 class，不重建 Portal、
  评论卡或 Markdown 投影节点。
- 评论卡固定或跟随正文时都不得截断消息列表的连续滚动：滚轮/触控板命中卡片且卡片内没有可继续
  滚动的内容时，应把同一滚动增量交给消息列表；完整编辑框自身存在可滚内容时优先消费，抵达其
  顶部或底部后再自然接续消息列表。
- **首次快速添加**：用户从选区点击“引用”创建 annotation 时，编号出现后立即在编号旁自动打开
  `w-72 h-11 rounded-full` 的单行实色 `popover` 卡片；该快速态只出现一次，不由 comment 是否为空
  推断。输入区无独立边框、底色或蓝色 focus 框，使用 `text-sm`，placeholder 为本地化的“添加可选
  评论…”。右侧使用 28px 高对比圆形操作按钮和 16px 图标：默认展示勾号，按住 `Command` 时切换
  为上箭头；空白评论时禁用。`Enter` 保存评论，`Command+Enter` 保存后立即发送整轮。按钮 tooltip
  在勾号与箭头两种状态下都同时展示“保存 ↵”和“发送 ⌘↵”，快捷键使用浅灰胶囊，不常驻占用
  评论卡上方空间。
- **hover 预览**：已有 comment 的正文编号在未激活时，hover/focus 于编号上方显示仅含评论正文的
  小型白色气泡；不显示字段名、编辑控件或所选文本。气泡使用 `rounded-md`、语义边框与
  `--popover-shadow`，内容保留换行并限制最大宽度；编号激活时隐藏，避免与编辑卡同时出现。
- **完整编辑**：首次快速态结束后，再点击编号（无论是否已有 comment）或从 chip 详情点击编辑，
  都打开 `w-80 min-h-32 rounded-surface` 实色卡片。textarea 无独立边框、底色或蓝色 focus 框，
  与卡片表面融为一体，并继续显示本地化“添加可选评论…” placeholder；左下角只放无底色、无圆圈
  的垃圾桶图标，右下角依次为较扁的描边“取消”和高对比深色“保存”胶囊按钮。无标题、字段 label
  或分隔线。草稿与已保存评论相同时保存禁用；清空后保存只移除 comment，不删除 annotation，只有
  垃圾桶才删除整条 annotation。
- annotation chip 详情按 `1.`、本地化“所选文本：”、冻结摘录、本地化“用户评论：”、已保存评论
  的顺序纵向排版；字段名使用 `muted-foreground`，内容使用 `foreground`，无 comment 时省略评论
  分组。详情不内嵌输入表单；编辑和删除仍使用 `Button size="icon-2xs" variant="ghost"`，共享顶部
  对齐和 hover/focus 显现规则，并始终保留布局空间。

### 审阅 / 文件行评论

审阅 Diff 与文件源码视图共用会话级本地评论。评论卡是行内容的一部分，不使用 Teleport；切换
审阅维度、文件标签或会话时只重新投影同一条稳定评论，不能按当前 DOM 行号重新猜测锚点。

- Diff 只显示一个行号槽：删除行显示旧行号并锚定 `L`，新增和未修改行显示新行号并锚定 `R`；
  行号分别使用 `destructive`、`success` 和灰色次级文字。hover 整条有效源码行时，完整行号继续
  渲染，20px、`rounded`（4px 圆角）的深色正方形 `+` 按钮覆盖 gutter 右侧两位数字的视觉宽度；
  三位及以上行号允许露出未被覆盖的高位，不能把整串行号切换为不可见。按钮四边必须清晰可见，不能在小尺寸上沿用
  `rounded-md` 变成近似圆形；按钮边长与 20px 行高一致并贴首行顶部，不能要求指针先精确进入行号槽；
  点击入口创建当前行的 Review 单行评论；按住入口纵向拖动时创建连续多行评论，拖动可跨删除、新增
  和未修改源码行。拖动中的范围使用统一 `primary` 浅底，入口跟随当前终点；松开后创建卡插在所选
  可视范围下方，创建态结束后移除范围底色。指针接近审阅滚动区上下缘时按动画帧连续滚动，并在
  松手、取消、切换来源或卸载时同步清理滚动帧与全局监听。最终锚点以拖动终点所属的 `L` / `R`
  侧归一化，起点
  落在另一侧或空侧占位时映射到该侧在同一变更块中的对应行，snapshot 必须从归一化后的实际源码
  范围截取，不能把混合 diff 行文本拼成伪源码。相同 side、范围和源码身份只能有一条评论，不同
  范围允许重叠；已有精确范围再次点击或拖动无效，但入口仍按同款显示，避免 hover 反馈跳变。
  源码前不再显示 `+` / `−` 符号或为其预留列；增删只通过行号色、
  浅色行背景与最左侧语义色竖条区分。fold、meta、二进制和富媒体预览不提供评论入口。行号与源码
  同为 12px（见「Diff 横向滚动」一节的字号与行高约束）；评论入口的 `+` 覆盖行号末端但不参与布局，
  不额外挤压正文。
- 文件源码选区操作条在“引用”旁并列“评论”，两项同高、实色 `popover`、以细分隔线区分。创建卡
  尚未提交时可暂时保留轻量选区底色；评论保存后不再给关联源码行铺额外高亮，只把卡片插在范围
  结束行之后。Review 投影同样不因已有评论覆盖 diff 行本身的颜色；多条重叠范围按创建顺序稳定排列。
- Review 中归一化为右侧 `R` 的单行或多行评论继续与文件面板双向共享；归一化为左侧 `L` 的评论
  只投影到 Review、composer 和已发送消息，绝不挂到文件面板当前源码上。
- 本地评论卡使用实色 `card`、语义边框和小圆角。标题与目标位置为 `text-2xs`，正文为 `text-xs`；
  创建态 placeholder 为“请求更改”，底部使用紧凑的“取消 / 评论”。保存态点击正文直接进入编辑，
  编辑态为“删除 / 取消 / 保存”。textarea 不显示蓝色外框，键盘 focus 使用统一 soft ring。普通
  `Enter` 等同当前主操作（创建态“评论”、编辑态“保存”）；`Command+Enter` / `Ctrl+Enter` 在光标处
  插入换行，`Shift+Enter` 保留 textarea 原生换行。输入法组合态的 Enter 只确认候选，不得误提交。
- composer 中 Review comments 使用独立的 `N 个评论` chip，不计入引用或文件已选文本。详情项纵向
  排列：文件图标后只显示可点击的文件名链接，hover 链接展示完整路径 tooltip，点击以文件预览标签
  打开并跳到评论起始行；随后无分隔点地排列前景色左/右标签与灰色行号范围，再显示评论正文。
  文件名与路径的显示规则、最大宽度和断词方式必须与右侧文件标签一致：项目内路径从项目根目录
  开始，项目外且位于用户目录内的路径从 `~` 开始，不能直接泄露冗长的用户目录绝对前缀。路径
  tooltip 使用
  body Portal 时，必须以受控展开状态延迟关闭父详情，保证鼠标可从文件名进入二级 tooltip，不能把
  进入二级 tooltip 判定为离开 `N 个评论` 详情并卸载整组内容；从二级 tooltip 返回父详情时还要
  由父内容自身的 pointer enter 明确撤销待处理关闭，不能只等待定位库再次派发 open 事件。
  条目间用语义分隔线；每项删除只作用于稳定 comment id。
  发送后在对应用户气泡上方复用同一 chip 与详情布局，但切换为只读态，不显示逐项或全部删除入口；
  App 重载和后端 transcript 合并后仍须从 `Message.reviewComments` 恢复，不能只依赖 composer 草稿。
  编辑最近一条用户消息时，也必须从 `Message.reviewComments` 克隆独立评论草稿并显示可删除 chip；
  取消编辑不能改动原消息或主 composer，重发必须使用编辑后的评论数组，禁止隐藏保留已被用户删除
  的评论。正文、附件与引用都为空而仅剩评论时仍属于有效编辑载荷。

### 行内 Skill chip

Skill 由斜杠命令选中后，作为**不可编辑的行内 chip 落在输入框正文里**，而不是像引用 pill 那样堆在输入框上方。区别的理由：引用是附带的结构化载荷，位置无语义；Skill 是这句提示词的一部分，用户需要看到它在句子中的位置，并能像删普通文字一样用退格取消。

插件提及（`@插件名`）使用同一套行内 chip 机制（`plugin-mention-chip`）：主输入框与消息编辑器共用 `markdown-links.ts` 的工厂函数。`@` 前缀本身已表明这是插件提及，不再加图标；文字色用 `--primary` 与 Skill chip（`IconSparkles` 图标、正文色）区分。

- chip 几何为 `inline-flex items-center gap-1` + `rounded-[0.3125rem]` + `px-[0.3125rem] py-[0.0625rem]`，底色 `--primary` 9%，0.5px `--primary` 22% 外描边（box-shadow），字重 500，字号 `text-[0.8125rem]`，`vertical-align: baseline` 保证与同行文字基线对齐。
- Skill chip 前置 14px（`0.875em`）`IconSparkles` 图标，颜色 `--muted-foreground`，与斜杠菜单里的 Skill 图标同源，便于识别这是 Skill 而非普通文本或链接；插件提及 chip 不设图标，靠 `@` 前缀区分。
- chip 整体 `contenteditable="false"`、`user-select: none`、`white-space: nowrap`，作为单个字符单位参与光标移动与删除。
- chip 两侧必须包 ZWSP 边界 span（与 Markdown 链接同一套 `data-editor-boundary` 机制）：WebKit 无法把光标停在不可编辑节点旁，没有边界时光标会陷进 chip 内部、方向键失效；方向键跨 chip、退格整删 chip 由 `markdown-links.ts` 的边界辅助函数统一处理。
- 退格删除必须走边界辅助函数的精确区间删除（一次删一个 chip）：若交给 WebKit 原生退格，相邻的多个不可编辑 chip 会被当成一个原子组整体清掉。
- chip 在草稿文本里序列化为 `[/展示名](skill://绝对路径)`，与插件提及 `[@名](plugin://id)` 同一套 token 机制；发送前剥离该 token，Skill 通过结构化字段下发，正文不重复携带。
- 输入框正文是 Skill 选择的唯一真相：删除 chip 即取消该 Skill，不再提供独立的删除按钮。
- 已发送消息中的 Skill 仍使用只读 `SkillPill`（消息体已定稿，无需行内编辑语义）。
- 已发送消息中的插件提及与数据提及由 `MarkdownView` 渲染为 `.markdown-plugin-mention`，视觉与输入框 chip 完全一致（`rounded-[0.3125rem]`、`px-[0.3125rem] py-[0.0625rem]`、底色 `--primary` 9%、0.5px `--primary` 22% 外描边、文字 `--primary` 500 字重、`text-[0.8125rem]`），只读、不可交互，tooltip 显示插件 id 或数据目标。
