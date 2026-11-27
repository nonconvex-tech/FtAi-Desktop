# 设置页规范

> 所属规范：[UI 风格规范](../UI-STYLE-GUIDE.md)。改 `packages/client/app/src/client/components/react/settings/` 前必读。

### 设置页分区与设置行卡片

设置页的视觉一致性由 **CSS token + 组件封装 + 本节** 三层共同保证。本节约定「必须用哪些组件」，而不是「必须写哪串 class」——几何与配色已经全部收进 `packages/client/app/src/client/styles/index.css` 的 `--settings-*` token 与 `.settings-*` 公共类，组件是唯一的消费者。**在 `packages/client/app/src/client/components/react/settings/` 下手写页头、卡片外壳或裸容器一律视为漂移**，历史上正是逐页复制 class 串导致同一个设置页出现两种卡片、两种行高和两条列宽基准。

#### 必须使用的组件

| 组件 | 职责 | 关键 props / children |
|---|---|---|
| `SettingsPage` | 每个设置子页面的唯一外壳：固定页头 + 可选页级工具条 + 居中滚动内容列 + 可选底部操作条 | `title`、`description`、`back`；ReactNode `titleSuffix` / `action` / `toolbar` / `footer`、`children`；回调 `onBack` |
| `SettingsGroup` | 功能分组：功能名与说明在卡片外，卡片内只承载同一功能的内容 | `title?`、`description?`、`variant`；ReactNode `titlePrefix` / `titleSuffix` / `action`、`children` |
| `SettingsRow` | 卡片内单条设置行 | `title`、`description?`、`truncateTitle?`；children / `titleSuffix` / `icon` / `action` / `content` |
| `SettingsSegmented` | 设置行右侧的分段控件 | `value`、`onValueChange`、`options`（`value` + `labelKey` + `icon?`）、`groupLabel` |

组件以 `children` 承载默认内容，以同名 ReactNode 属性承载具名内容，事件为 `onBack` 等回调。`SettingsSegmented` 使用 `value` / `onValueChange`，显式接收所属 `messages` 作用域，选项继续用语义化 `labelKey`，不读取其他作用域文案；原生 radio 提供一组一个 Tab 入口与方向键选择。返回按钮和弹窗关闭按钮从应用的 `CoreMessagesProvider` 订阅核心文案，语言切换无需重新挂载。

- **禁止**在设置页写 `h2.text-2xl`、`mx-auto w-full max-w-4xl`、`rounded-surface border border-border/70 bg-card`、`items-center px-4 py-3`、逐行 `border-t border-border/60`。前四项由 `SettingsPage` / `SettingsGroup` / `SettingsRow` 提供，分隔线由 `.settings-card > * + *` 自动补齐。逐行手写 `border-t` 还有个隐性 bug：条件渲染关掉首行后会剩一条悬空分隔线。
- 页头与内容共用 `.settings-column`，因此列表页与详情页必然同宽，切换视图不会出现宽度跳变；不要给单个页面另设列宽。
- `capabilities/Center.tsx`（能力中心）不是设置页，**不属于本节适用范围**：能力包、技能和 MCP 的列表与详情只在那里，不要改成 `.settings-card` 行列表，也不要在设置里另开一页。
- 设置页已全部收敛到上述组件，**没有例外页、没有逃生档**；遇到套不进来的场景，先补本节规范，不要在单个页面内另起旁路。

能力包、技能与 MCP 只在能力中心管理，别处要跳过去用 `shell.openCapabilities(location)`。「功能与插件」沿用 IconApps，能力中心仍用 IconPuzzle。MCP 编辑、功能开关和第三方插件管理仍使用 SettingsPage、SettingsGroup、SettingsRow；`alwaysOn` 的功能不列在「功能与插件」页，未知元数据的功能仍保留禁用保护；键值编辑沿用 form 卡片，密钥只写不读，已设置的值显示占位提示。能力中心沿用 max-w-4xl 内容列、PageHeading 和原插件图标/两列市场列表；详情复用同一列宽，面包屑只出现在统一窗口顶栏。已安装能力包的图标：停用半透明，有更新绿点，有问题红点（优先于绿点）；悬浮说明写版本、状态和问题原因，同名能力包再写「来源 · 短 id」。

#### 功能页与设置页的分工

任务的创建／编辑弹窗中，时间和高级选项复用 `SettingsGroup` / `SettingsRow`；文本输入放卡片外，依赖另一开关的选项只在可用时呈现。已安排侧栏复用 `app-shell-context-header`、侧栏行的交互档与折叠／拖宽布局；任务名和时间／频率分两行，运行记录缩进在任务行下。

功能页（`FeaturePage`）回答「现在怎样、有什么、怎么用」，设置页只放配置。产品约束见 `docs/features/feature-pages.md`。

- 外壳只用 `FeaturePage`：整页一起滚动，内容列与设置页共用 `.settings-column`，标题后可跟 `InternalUserMark`，有设置页时页头右侧放 outline 的「设置」（`IconSettings`）。不另写列宽和滚动容器。
- 功能页不是设置页，不要把内容排成一列设置行。按用户所处的阶段各走一种布局：未开启讲清这是什么并只给一个主操作，进行中显示进度，要用户动手时排出步骤，正常时先给状态和数字；不用同一个骨架换文字。
- 这几种布局用 SDK 的同一组部件拼，不在插件里重画：`FeatureIntro`（未开启的首屏）、`FeatureStatus`（第一张状态卡，`active`、`idle`、`attention` 三档）、`FeatureStats`（卡片里的关键数字，可点）、`FeatureSteps`（编号步骤）、`FeatureTiles`（并排的入口或用法）、`FeatureBadge`（图标底座）、`FeatureMonogram`（名字首字头像）。
- 分区标题用 `SettingsGroup variant="plain"`，卡片外观用 `.settings-card`（直接子元素之间自动补分隔线，一整块内容要包一层）。
- 内容按它本身的形态画：消息和知识都是可展开的列表，折叠看摘要，展开看全部。能操作的就做成能点的：示例问题用内部 SDK 的 `useStartChat` 新开对话直接问，要用户自己写内容时用 `useNewChat` 只开对话，不放静态列表。
- 状态、统计、恢复操作（暂停、恢复、重试）放功能页；开关、范围、偏好、破坏性操作（清除数据）放设置页。功能页遇到只能靠破坏性操作恢复的错误时，状态行给「打开设置」，确认留在设置页。
- 「功能与插件」里的一方功能关着时，功能页由应用画（`FeatureOffView`）：名称、说明、包里的开启说明（`meta.enableNotice`）与一个「开启」主按钮，页头照常有「设置」；插件的页面只画开着的样子。开启说明总是摆在开启控件旁边（关着的功能页上、详情页开关的下面），按下即开启，不另弹确认，也不把用户送去设置页（docs/features/feature-pages.md 的「功能开关」）。会扫描外部客户端内存的诊断（如「检查环境」）只在开着、需要处理时出现，检查进行中与分项结果放在下方的 `.settings-card` 中，未通过项在行尾给出针对性恢复入口。

#### 侧栏分组

新页面按下表登记在 `settings/settings-pages.tsx`，不开只有一页的分组。同一对象的内容合在一页、各占一个分组：额度是「账户」页的分组，Chrome 扩展是「浏览器」页的分组。

| 分组 | 放什么 | 页面 |
|---|---|---|
| 通用 | 应用本身与账户 | 账户、常规、个性化、快捷键、网络、软件更新 |
| 集成 | 接入模型、数据与外部能力 | 模型、数据源、功能与插件、浏览器、电脑操控、画中画 |
| 本地数据 | 管理留在本机的数据 | 工作树、已归档对话、旧版数据、存储空间 |

插件的设置页不占侧栏：入口在「功能与插件」页那一行上（第三方插件是行上的「设置」按钮，FtAi 功能是整行进入的详情页），内容是这一页的二级页（见下一节）。插件声明的 `group`、`order` 不再生效，SDK 2.0.0 已发布，所以字段保留。只有 `alwaysOn` 的功能例外：内置功能与送达通道不列在「功能与插件」页，没有那一行，有设置页的（软件更新）留在「通用」。

**电脑操控（`@ftai/plugin-computer-use`）是唯一一个占侧栏的一方功能设置页**：在「集成」组浏览器之后单独一格（order 61），页面内容仍是「功能与插件」里那一行的详情（`FeatureDetail` 的 `standalone` 形态，不显示返回）。入口常驻——它按插件管理列表判断在不在（停用的插件也还在列表里），所以关掉后入口还在，点进去只剩「开启此功能」开关，能重新打开。只在支持电脑操控的系统（macOS 14 及以上）上有这一格：其他系统（Windows、macOS 14 以下）上宿主不装这个功能，列表里没有它，入口不出现；平台判断只在宿主，界面不另做判断；停用时页面原地切换成这一形态，不跳去别处。它的 `settings.group`、`order` 同样不生效，位置由核心侧栏表（`settings-pages.tsx`）写死。这是核心侧栏表针对这一个功能做的特例，不扩展插件 SDK 契约，其他插件的设置页仍不占侧栏、仍从「功能与插件」页进入。

电脑操控页「系统权限」分组的标题后面（`SettingsGroup` 的 `titleSuffix`）放一个 24px 的刷新图标按钮：`IconRefresh`、`icon-button-tertiary`，配 tooltip 与 `aria-label`（「刷新权限状态」）。它只重读三项系统权限，「始终允许的应用」名单不动。反馈与模型菜单里托管模型清单的刷新一致：刷新时图标至少转满一圈、停在整圈处，完成后换成 `IconCheck` 1.5 秒，tooltip 与 `aria-label` 同步改为「权限状态已刷新」；读失败时不显示对勾，错误照常在页尾提示。窗口重新获得焦点、页面重新可见时仍会自动重读，这颗按钮是手动补充。

打开设置时不指定页面（齿轮、菜单、快捷键）默认进「账户」；没有账户页的应用实例进「常规」。正在看的页面消失时回「常规」。

#### 二级子视图

由某一行进入、内容从属于该行的页面（浏览历史、开源许可、Chrome 扩展详情、个性化的个人指令与管理记忆）**不占侧栏条目**：点行内动作后**就地**把父页换成 `SettingsPage back`，`onBack` 回调退回父页，而不是并排渲染或跳去别处。这类页面只在从属关系足够强时使用——许可信息从属于「常规」、浏览历史从属于「浏览器」，各自单独占一格会把侧栏层级撑平。面包屑要能说出子视图的名字，新增子视图时在 `SettingsBreadcrumbs.tsx` 补上。子视图组件本身只出 `SettingsGroup`，外壳由父级给出（先例：`BrowserSettings.tsx` 的历史详情、`GeneralSettings.tsx` 的许可详情）。子视图不跨 tab 存活：切走或重新点父页导航项都要退回父页，否则侧栏高亮停在父页、内容却还是子页。

插件的设置页也是二级页，但页面由插件自己画，位置仍是 `feature:<id>`，输入框等入口可以直达：`settings-pages.tsx` 给它标上父页，侧栏高亮和面包屑都跟父页走；`SettingsPage` 从外层拿到返回动作，插件不用声明：回这个功能的功能页或「功能与插件」列表（`shell.backFromFeatureSettings`，详情页同一规则）。导航历史的上一步就是其中之一时沿历史退回去，否则去列表并替换掉当前这一条（`history.replace`），这一页不留在后退路径上，与窗口栏的后退交替点不会来回跳。不按设置底下盖着哪一页判断：历史退回设置页时底下留着的可能是之后才去的功能页。插件页内部的详情显式传 `back` 时，以它自己的为准。电脑操控是唯一不按这条走的插件设置页：它是一级页（上一节），`feature:computer-use` 直接登记在侧栏表里，没有父页和返回，也不作为「功能与插件」的二级页出现。

FtAi 功能的详情页（`FeatureDetail.tsx`）是「功能与插件」的子视图（电脑操控改为侧栏一级页，用的是它的 `standalone` 形态），按包名记在 `settingsDetail` 里，关着时也能进。第一张卡片是「开启此功能」开关，关着时开关下面列出开启说明：插件有设置页时，开关经 `SettingsPageLead` 放进插件自己画的 `SettingsPage` 最前面（页面自己传 `back` 的内部详情不放），插件不用画；常驻的一方功能关着时设置页照样在、照样能改。没有设置页（或不常驻的插件停用了）时由应用画整页，有功能页的在页头放「打开」。直达的 `feature:<id>` 画的是同一页；在那里关掉时先换到这一行的详情，不让页面随插件撤销跳回「常规」（独立页例外：原地停在关着的这一页）。

#### 分组与卡片形态

`SettingsGroup` 的 `variant` 只有三档，不要另造：

- `rows`（默认）：设置行列表卡片。分组标题 `text-sm font-semibold`，说明紧随其下（`--settings-group-title-gap`，宽度受 `--settings-group-description-max-width` 约束）。标题后可跟内部用户标记等身份标记。**不要给每一行单独套卡片**，那样会把分组语义打散成一堆等权色块。
- `form`：带内边距的表单卡片（新建/编辑供应商、MCP 等），内部按字段纵向排列，不画行分隔线。卡片内不再重复写小标题——功能名一律走分组标题，放在卡片外。
  - 留空也能用、多数人不碰的字段（自定义模型服务的名称与请求头）收进卡片末尾的「高级选项」，必填项不收。
    - 入口是一颗弱化按钮：`Button variant="ghost" size="2xs"` + `-ml-2.5 w-fit text-muted-foreground`，左缘与字段标签对齐。
    - 收起时前置 `IconChevronRight`，展开时换成 `IconChevronDown`，不加旋转过渡；按钮带 `aria-expanded`。
    - 展开后字段就地排在入口下方，间距与其他字段相同。
    - 默认收起。已存了非默认值的（如有请求头）打开时就是展开的，免得配置藏起来看不到。
- `plain`：空状态、配置错误提示、纯展示名单这类整页态，不进卡片，保持居中或贴顶的原样式。

同一页多个分组之间的间距由 `--settings-group-gap` 统一，调用方不加 `mt-*` / `gap-*`。

#### 设置行右侧控件

行右侧控件区是 `.settings-row-control`，自带 `--settings-row-control-min-width` 下限，使同一页里类型各异的控件不出现宽窄锯齿边。允许的控件只有以下六种：

| 控件 | 规格 | 场景 |
|---|---|---|
| 开关 | `ui/switch`，必须给 `aria-label` | 布尔项 |
| 下拉 | `ui/select` 或 `ui/dropdown-menu` 触发器 | 少量枚举、选项会增长 |
| 分段控件 | `SettingsSegmented`，轨道宽 `--settings-segmented-width` | 2–3 个固定互斥项（主题、语言） |
| 带文案按钮 | `Button variant="outline" size="sm"` + `h-8 shrink-0 gap-2 px-3`，图标 `size-4` 前置 | 行内操作的默认形态 |
| 主操作按钮 | 同上但 `variant="default"` | 该行唯一且明确的主操作 |
| 进度条 + 数字 | `.settings-meter` + `.settings-meter-fill`，填充比例与语义色由 `--settings-meter-value` / `--settings-meter-color` 两个行内变量给出；数值加 `tabular-nums` | 配额、用量类只读指标；下载进度 |

- 进度条必须走 `SettingsRow` 的 `content` 插槽占满整行宽，数值留在右侧控件区：挤进控件区会被压成一小段，读不出比例。阀值写在页面常量里并只写一处，不派生 `is-low` 这类档位 class。
- 一列用量行（「存储空间」页的各类数据）里某一行要带去处理它的入口时，用带文案按钮放在数值之前，数值始终在最右，一列数值才对得齐；入口进的是另一个设置页，不在本行做清理。
- 整行进入二级页不是控件：`SettingsRow` 传 `onOpen`，整行变成按钮，悬停铺 `--settings-row-hover-surface`，右侧只放状态文字（按下一条的只读值写）和组件自带的箭头，不放其他控件（按钮里不能再套按钮）。只用于这一行要做的事全在二级页里的条目（「功能与插件」的 FtAi 功能），行上还有别的操作时用带文案按钮进二级页。
- 只读值不是控件，不占上面六种之一：行右侧只显示一个值（配额的统计周期、旧版数据页各类的导入数量）时直接放 `text-sm tabular-nums` 文本。值是这一行要读的主信息时加 `font-medium`，作为条目的附带计数时用 `text-muted-foreground`；不要套徽标或按钮样式。只有一个计数的行不要把它写成标题下的说明，一列单行读下来更紧凑。

- 开关控制的条目另有细节要配（主动助理的每个来源）时，开关之前可以放一个带文案的 outline「设置」按钮，点开弹窗配细节；开关关着时不显示这个按钮，开关始终在最右。行上只放这两个，状态写在说明里，有问题时整行加 `.settings-row-attention`。
- 破坏性操作仍走 `outline`，只在图标上用 `group-hover:text-destructive` 提示。
- 「功能与插件」页：FtAi 功能的行整行进入详情页，右侧只有「已开启 / 已关闭」和箭头，开关在详情页里。第三方插件不在这一页，在能力中心的「插件」Tab（行上是更新与开关，设置页入口、卸载在插件详情里）。
- 同一页的「凭据访问」分组（插件读别人保管的凭据要用户允许）只在有条目时出现：每行标题是引用名，说明写哪个插件请求读取或可以读取，右侧只有一个带文案的 outline 按钮（「允许」或「撤销」），进行中禁用并换成 `IconLoader2 animate-spin`。请求排在允许之前。第一次出现的请求另用带操作的主界面提示问一次，不另造弹窗。
- 分区头部的新增入口同样使用带文案的 outline 按钮。
- 手写 `<button>` 的合理特例只有分段控件（已封装进 `SettingsSegmented`）、整行进入二级页（已封装进 `SettingsRow` 的 `onOpen`）与快捷键录制器；其余一律用 `Button`。

#### 状态行

页面要先回答「现在是什么状态」时（软件更新），在第一张卡片放一条状态行。它就是普通的 `SettingsRow`，不另造卡片形态，也不加状态图标：

- 标题说当前状态，说明写版本、时间或失败原因，右侧只放这个状态下唯一的操作，没有可做的就不放。
- 要用户决定的操作（下载并安装、立即重启）用主操作按钮，其余（检查更新、重试）用 outline。检查进行中按钮保留位置并禁用，图标换成 `IconLoader2 animate-spin`，避免整行跳动。
- 下载这类进度走 `content` 插槽的 `.settings-meter`，语义色用 `--primary`，百分比放在右侧控件区；总量未知时给轨道加 `is-indeterminate`（`.settings-meter.is-indeterminate`），填充循环滚动，不填固定比例，也不用 `animate-pulse`：停在一处闪烁的进度条看起来就是卡住了。
- 失败整行加 `.settings-row-attention`，不把文字改成红色。
- 跟状态相关的长文本（更新说明）是同一张卡片的下一行，走 `content` 插槽，随页面一起滚动，不设高度上限。
- 更新说明是 Markdown，统一用 `MarkdownView` 显示。设置页覆写 `--chat-font-size` 为 `--text-xs`，标题与间距随之缩小；更新弹窗用正文字号，弹窗宽 `max-w-xl`，说明区 `max-h-[min(24rem,50vh)]` 只滚说明本身。

网络页行内 `h-8 w-72` 文本输入（代理字段和测试地址）与工作树数量输入（`worktree-limit-input w-24 pr-7` 与上下箭头）是现有专用表单规格，不扩展成通用设置控件；新表单字段优先放在 `SettingsGroup variant="form"`。工作树步进箭头用公共 Button 的 icon 档收紧到原来的命中尺寸，保持焦点和禁用语义。

#### 只读长文本块

整页就是一段**只读长文本**的页面（`OpenSourceLicensesSection`）走 `SettingsGroup variant="plain"` + `.settings-license-text`：这一段文本就是本页唯一的容器，**随页面一起滚动**，不设高度上限、不在块内滚动，字号与字体族由调用方用 `text-xs` / `font-mono` 给出，底色与描边复用代码块 token，`aria-label` 用页标题说明这一段是什么。

- 形态对齐参考实现（Codex 的「打开源许可证」）：标题与说明之后直接是一份从头读到尾的文档，段落用 `---` 分隔。块内滚动会把一份声明切成需要单独操作的小窗口，也会逼出「键盘用户滚不动这个块」（`tabindex="0"` + 焦点环）这类只为绕开容器而产生的规则，因此不再采用。
- 代价是页面会很长：这类页面只在**内容本身就是交付物**时使用（许可、第三方声明）。其它只读文本仍走设置行；需要限高就说明它不该整页展示。
- 不要在文档里插入按钮、开关或折叠等可交互节点——声明要能被一次性选中复制。需要跳转的地址按纯文本平铺在正文里。
- 文本内容如果由脚本生成（`scripts/build/generate-license-notices.mjs` 产出 `packages/client/app/src/client/assets/licenses/third-party-notices.txt`），产物要一并提交，依赖变化后重跑并把 diff 一起带上；生成脚本必须在文件头写清数据源与排序规则，保证重复运行不产生 diff。
- 法律文本（许可原文、第三方声明）**不翻译**，中文界面下同样保留英文原文：逐字保留才有法律意义，这与「所有用户可见文案走 i18n」不冲突——页面标题与说明仍走 `settings.licenses.*`。

#### 列表尾部操作行与列表型弹窗

列表页的**页级动作**（获取新条目的入口、整页刷新）放在最后一张卡片之后、左对齐的一行里，而不是页头右上角：动作作用于整张列表，读完列表再看到它更顺，也不会和详情页返回键抢页头。做法是 `SettingsGroup variant="plain"` 包一个 `.settings-list-actions`（`flex flex-wrap gap-2`），按钮沿用设置行按钮档位（`size="sm"` + `h-8 shrink-0 gap-2 px-3`，图标 `size-4` 前置）：唯一的主入口用 `variant="default"`，其余用 `outline`。入口依赖的能力未就绪时**隐藏**该按钮，不要留一颗点了没内容的禁用按钮。

「浏览并安装」这类与管理已有条目语义不同的清单，做成**列表型弹窗**（`settings/DataSourcesSettings.tsx`），不要拼接成页面里的第二个分组：
- 外壳走 `ui/dialog`，`DialogContent` 放宽到 `max-w-xl`，`DialogHeader` 承担标题与说明。
- 清单容器沿用 `BrowserDataClearDialog` 的内嵌卡片（`divide-y divide-border/60 rounded-surface-inner border border-border/70 bg-card`），`max-h-[60vh] overflow-y-auto` 只滚清单本身；行为 `flex items-center gap-3 px-3 py-2.5`，主文本 `text-sm font-medium` 后跟 `text-2xs tabular-nums` 版本号与身份标记，说明 `text-xs leading-5 text-muted-foreground`。
- 行右侧四态：可安装用 `default` 按钮、可更新用 `outline` 按钮、已安装且最新用只读状态文本（`inline-flex h-8 items-center gap-1.5 px-3 text-xs text-muted-foreground` + `IconCheck size-3.5`），客户端装不上的条目**照常列出**并用同样式的只读文本「需更新应用」（`IconCircleArrowUp size-3.5`，`title` 写明所需版本）而不是从清单里过滤掉——用户要知道有这个源存在；状态文本与按钮同高以保持行高一致；进行中的行禁用按钮并把图标换成 `IconLoader2 animate-spin`。
- 加载中、加载失败（带「重试」outline 按钮）、空清单三种整体态都在弹窗内居中展示，不用 toast 替代；动作错误用一行 `text-sm text-destructive` 显示在清单下方，随弹窗关闭清空。
- 每次打开都重新拉清单，用户来这里就是想看有没有新东西。

从一份清单里选若干项、保存时整份提交的弹窗是列表型弹窗的**选择变体**（如从群聊清单里勾选要过滤的群）：
- 外壳同上。清单上方是带 `IconSearch` 前置图标的 `Input`（图标 `absolute left-3 size-4`，输入框 `pl-9`），占位文字带上条目总数。
- 清单卡片定高（`h-[min(56vh,26rem)] overflow-y-auto`），加载中、加载失败、空清单、搜不到四种状态都在卡片里居中，切换时弹窗不跳动。
- 行是整行复选按钮，沿用 `BrowserDataClearDialog` 的写法：`role="checkbox"` + `aria-checked`，方框自绘在最左，焦点环落在整行。方框之后可以放 `FeatureMonogram` 头像，名字后最多跟一个状态徽章，第二行是一条说明。被别的设置连带选上的行勾上并禁用，说明行写明随哪项设置。
- 每行都有第二行，行高才齐：没有别的可说时写这一行的状态。
- 打开时已选的排在前面，连带选上的紧随其后；勾选不挪位置，免得行从指针下跑开。
- 页脚左侧是已选数量（`text-sm text-muted-foreground`），连带选上的另外说明；右侧是 outline「取消」与 default「保存」，没有改动时「保存」禁用。

#### 行首图标

`SettingsRow` 的 `icon` 只用于条目本身有可辨认标识的列表（「模型」页的服务商：品牌图标，没有品牌图标的用 Tabler 图标）。图标放进统一的底座 `.settings-row-icon`（边长 `--settings-row-icon-size`，底色 `--settings-row-icon-bg`，与文字的间距 `--settings-row-icon-gap`；底色不用 `--accent`，它在暗色下与卡片几乎同色），调用方只给 16px 的字形，不自己画底座。同一张卡片里要么每行都有图标、要么都没有，否则文字左缘对不齐；只为装饰加图标的不加。

#### 只有图标的行内按钮

默认要求行内操作**带文案**：设置页里每行的操作各不相同，靠悬浮才能读出含义会让整页要逐个试。

**唯一例外**：同一张卡片内所有行的操作完全同构时（快捷键页每行只有「恢复默认」、归档页每行都是「删除 + 恢复」），可用 `Button variant="ghost" size="icon-2xs"` + `ui/tooltip`，并必须提供 `aria-label`。这类按钮**必须始终保留布局位置**（不可用时用 `invisible` 而非卸载节点），否则行内元素会随状态左右跳动。异构操作即使只有一个也必须带文案。

#### token 清单

改动设置页几何前先看 `packages/client/app/src/client/styles/index.css` 的 `--settings-*` 组，不要在组件里写等价的字面量：列宽与内容 inset、页头/章节/表单间距、卡片圆角/边框/底色/分隔线、行高与行内 padding、控件区下限、分段控件轨道/选中段底色与投影、进度条高度与轨道底色、警示行底色（整行警示态直接加 `.settings-row-attention`，不要在组件里另写底色或负边距）。规范未覆盖的新控件类型，**先补本节再实现**。

其中卡片底色、卡片描边、行分隔线、分段控件轨道与选中段底色这五个在 `.dark` 里有独立取值，依据见上文「暗色表面色阶」。**新增设置页表面色 token 时必须同时给出暗色取值**，不要只写一档就假定两个主题通用。
