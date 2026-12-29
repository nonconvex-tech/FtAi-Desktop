/**
 * 正式 React 插槽契约；注册与消息作用域均随调用方生命周期撤销。
 * 服务通过调用方 ctx.effect 持有注册、文案订阅；不向插件公开应用 store 或服务实现。
 */
/// <reference types="cordis" preserve="true" />
import type { ComponentType } from 'react'

export type MessageLocale = 'zh-CN' | 'en-US'
export type FeatureMessages = Record<MessageLocale, Record<string, unknown>>
export interface LocaleSnapshot { readonly preference: 'system' | MessageLocale; readonly locale: MessageLocale }
export interface MessageScope {
  t(key: string, named?: Record<string, unknown>, plural?: number): string
  n(value: number, options?: Intl.NumberFormatOptions): string
  d(value: number | Date, options?: Intl.DateTimeFormatOptions): string
  locale(): MessageLocale
  /** 未变化时必须返回同一引用，供 useSyncExternalStore 订阅。 */
  getSnapshot(): LocaleSnapshot
  subscribe(listener: () => void): () => void
}
export type FeatureIcon = ComponentType<{ className?: string | undefined }>
export interface FeatureRailEntry {
  label(): string
  icon: FeatureIcon
  activeIcon: FeatureIcon
  order: number
  /** 入口行尾的状态圆点（3.0 起）；返回 null 不显示，变化时 invalidate。侧栏收起时看不到，要在收起时也提示用 `sidebarAttention`。 */
  badge?(): FeatureRailBadge | null
  /** 入口出现在哪些顶层模式里（3.0 起），见 `FeatureEntryModes`。 */
  modes?: FeatureEntryModes
}
/**
 * 导航入口出现在哪些顶层模式里：`'all'`（缺省）是每个模式都有，数组列出模式 id，应用自带的模式是 `'work'`。
 * 从别处打开不属于当前模式的页面时，先切到它所在的模式；不限定模式的页面留在当前模式里打开。
 */
export type FeatureEntryModes = 'all' | readonly string[]
/** 导航入口的状态圆点：`label` 说明原因，悬停时显示，读屏随入口名称一起朗读。 */
export interface FeatureRailBadge {
  label: string
  /** `info` 是未读等提醒（蓝点，缺省），`danger` 是要用户处理的问题（红点）。 */
  tone?: 'info' | 'danger'
}
/** 导航栏「更多」菜单里的一项，按 order 升序排列。 */
export interface FeatureMoreEntry {
  label(): string
  icon: FeatureIcon
  /** 用户把它固定到图标栏后，当前入口的图标；不给时沿用 icon（没有同形 filled 版图标的功能）。 */
  activeIcon?: FeatureIcon
  order: number
  /** 入口出现在哪些顶层模式里（3.0 起），见 `FeatureEntryModes`。 */
  modes?: FeatureEntryModes
}
/** `actions` 是标题右侧的按钮（如开关页面自己的侧栏），不接收 props。 */
export type FeatureToolbar = { title(): string; actions?: ComponentType } | { tabs: ComponentType }
export interface FeatureView {
  component: ComponentType
  /** 缺省不显示导航入口；经本功能操作打开，且不提供右栏主标签。 */
  rail?: FeatureRailEntry
  /** 把这个视图作为功能页放进「更多」菜单；已有 `rail` 时不生效，同一功能只占一个导航位置。 */
  more?: FeatureMoreEntry
  toolbar: FeatureToolbar | (() => FeatureToolbar)
  internal?: boolean
  sidePanel?: 'browser' | 'tab'
  sidePanelVisible?(): boolean
  /** 视图自己的列表，打开视图时显示在侧栏的导航下方，摆法见 `contextLayout`；根元素用 `<aside>`，不接收 props。 */
  context?: ComponentType
  /**
   * `context` 在侧栏里的摆法（3.0 起）：
   * - `above`（缺省）：放在会话列表上方，按内容收缩，最高占 45%，下方照常显示会话列表；
   * - `replace`：占满导航下方，会话列表仍挂载、只隐藏，只作用于它的「需要处理」开关与多选批量栏一并收起，已有的多选清空。
   */
  contextLayout?: 'above' | 'replace'
  /**
   * 视图托管的会话：主列显示的会话，右栏、子 agent 与作用于主列的快捷键都跟着它，首页的当前会话保持不变（同已安排页）。
   * 返回 null 表示此刻没有会话；变化时 invalidate。有会话时按会话使用右栏，不看 `sidePanel`；
   * 没有会话时按 `sidePanel` 用页面自己的右栏（作用域 `feature:<id>`），没声明就没有右栏。
   */
  session?(): string | null
  /** 用户通过导航打开这个视图（导航栏、前进后退、插件自身的跳转）；从盖着它的设置回来不算。 */
  onOpen?(): void
  /** 视图内部的位置进应用的前进、后退历史，缺省只记「在这个视图」；例如标签页式的视图报当前标签，后退先在标签之间退。 */
  history?: FeatureViewHistory
  /**
   * 功能开关关闭时仍由视图自身渲染，不由应用替换为通用关闭页。
   * 适用于开关仅控制其中一部分能力的常驻一方功能（如远程控制的「设备」页：关掉被控开关时仍需管理本机接入的远程设备）。
   */
  renderWhenOff?: boolean
}
/** 功能视图报给应用历史的位置，用字符串 key 表示；只在本次运行的内存里保留，不落盘。 */
export interface FeatureViewHistory {
  /** 当前位置的 key；返回值变化后调用 invalidate 即记一条历史，不想进历史的状态不要编进 key。 */
  current(): string
  /** 前进、后退时切到 key 对应的位置，先于它调用视图的 onOpen。 */
  restore(key: string): void
  /** key 对应的位置是否还在（如标签已关掉）；不在时前进、后退跳过这条，不调用 restore。 */
  isRestorable(key: string): boolean
}
/**
 * 一个顶层模式（3.0 起），与应用自带的「工作」模式并列，由窗口顶部的切换器选择；没有功能声明模式时不显示切换器。
 * 每个模式有自己的侧栏列表与主页面，各自记住停在哪一页；切走后两者仍挂载、只隐藏，草稿与滚动位置都在。
 */
export interface FeatureMode {
  /** 模式标识，规则同功能 id；`'work'` 是应用自带的，重名时跳过这个模式。 */
  id: string
  label(): string
  /** 悬停切换器时显示在名称下面的一句说明。 */
  description?(): string
  icon: FeatureIcon
  /** 选中时的图标；不给时沿用 icon。 */
  activeIcon?: FeatureIcon
  /** 在切换器里从左到右的位置；应用自带的「工作」是 100。 */
  order: number
  /** 模式的主页面。功能开关关着时整个模式不出现，除非声明了 `renderWhenOff`；`internal` 同功能页。 */
  view: Omit<FeatureView, 'rail' | 'more' | 'context' | 'contextLayout'>
  /** 这个模式里侧栏导航下方的列表，占会话列表的位置；根元素用 `<aside>`，不接收 props。 */
  sidebar: ComponentType
  /** 侧栏的「新对话」、快捷键与菜单在这个模式里调用它；应用先打开模式的主页面。 */
  newChat(): void
  /** 主页面此刻是不是空白的新对话：是时侧栏的「新对话」高亮，变化时 invalidate。 */
  isNewChat?(): boolean
  /** 侧栏的搜索按钮与快捷键在这个模式里调用它，应用先展开侧栏；不给时这个模式没有搜索按钮。 */
  openSearch?(): void
  /** 停在别的模式时，切换器上这个模式的状态圆点；返回 null 不显示，变化时 invalidate。 */
  badge?(): FeatureRailBadge | null
}
export type FeatureMenuPlacement = 'app' | 'help'
export interface FeatureCommand {
  id: string
  label(): string
  run(): void
  appMenu?: FeatureMenuPlacement
  accountMenu?: { icon: FeatureIcon }
  shortcut?: { mac: string; other: string }
  available?(): boolean
}
export interface FeatureTab<D = unknown> { id: string; kind: `feature:${string}`; data: D }
/** 固定使用右栏。'bottom' 仅为兼容旧插件，行为与 'side' 相同。 */
export type TabSurface = 'side' | 'bottom'
export interface FeatureSidePanelTab<D = unknown> {
  component: ComponentType<{ tab: FeatureTab<D> }>
  icon: FeatureIcon
  title(tab: FeatureTab<D>): string
  tooltip?(tab: FeatureTab<D>): string
  dimmed?(tab: FeatureTab<D>): boolean
  /** 新插件使用 ['side']。 */
  surfaces: readonly TabSurface[]
  create: { label(): string; available(): boolean; data(): D }
  shortcutCommand?: string
  singleton?: boolean
  minWidth?: number
  persist?: {
    save(data: D): Record<string, unknown>
    restore(saved: Record<string, unknown>, context?: { sessionId?: string }): D | null
  }
  /** 面板随会话接替（如编辑重发）迁到新会话时调用；返回更新后的标签数据。 */
  transferSession?(data: D, fromSessionId: string, toSessionId: string): D
  dispose?(tab: FeatureTab<D>): void
  focus?(tab: FeatureTab<D>): void
}
export interface FeatureSessionGroup { id: string; createdAt: number }
export interface FeatureSessionGroups {
  load(): Promise<void>
  groupOf(sessionId: string): FeatureSessionGroup | null
  orderSessions<S extends { id: string }>(groupId: string, sessions: readonly S[]): S[]
  defaultOpen(groupId: string): boolean
  row: ComponentType<{ groupId: string; open: boolean }>
}
export interface FeatureMarkdownBlock<D = unknown> {
  lang: string
  parse(content: string): D | null
  component: ComponentType<{ data: D }>
  plainText?(data: D): string
}
export interface FeatureSessionDriver { drives(sessionId: string): boolean }
/** 会话行上的功能标记：本功能建的会话在侧栏行上带一个小图标（同已安排对话的时钟），悬停写 `label`。 */
export interface FeatureSessionMark {
  marks(sessionId: string): boolean
  icon: FeatureIcon
  label(): string
  /** 永久删除 `marks` 认领的会话会连带删掉功能自己的数据时，确认框里加的一句说明，已按当前语言；`sessionIds` 是这次要删的会话里认领的那些。 */
  deleteNotice?(sessionIds: readonly string[]): string
  /**
   * 用户在写着 `deleteNotice` 的确认框里点了删除、还没开始删时调用，`sessionIds` 同上；出错或 3 秒没答时照常删除。
   * 从别的设备上删除时没有这个确认框，也不会调用：功能据此分辨用户有没有见过说明。
   */
  deleting?(sessionIds: readonly string[]): Promise<void>
}
/** 用户从应用移除本机项目时，功能连带清掉自己的数据。 */
export interface FeatureProjectRemoval {
  /** 打开确认框前调用：要加的一句说明，已按当前语言，不加时为 null；出错或太久没答时不加。 */
  notice(path: string): Promise<string | null>
  /** 项目已经移除；`path` 是它的目录。 */
  removed(path: string): void
}
export interface FeatureSettingsPage {
  label(): string
  icon: FeatureIcon
  /** 不再生效：设置页不占侧栏，入口在「功能与插件」页。SDK 2.0.0 已发布，字段保留。 */
  group: 'personal' | 'integrations' | 'coding'
  /** 只决定 `alwaysOn` 功能的设置页在侧栏「通用」里的位置；其余不再生效。 */
  order: number
  component: ComponentType
  /**
   * 仅内部用户可见：入口、实际页面及历史恢复共用身份门禁，设置「功能与插件」页也按此标记过滤。
   * 那一行紧跟名称显示内部标记；页标题由插件用 SettingsPage.titleSuffix 挂 InternalUserMark。
   */
  internal?: boolean
}
export type { ComposerSession, ComposerSendRequest, SlashCommandUi, FeatureSlashCommand, ChatOverlayProps } from './composer.js'
import type { ComposerSession, ComposerSendRequest, FeatureSlashCommand, ChatOverlayProps } from './composer.js'
export interface FeatureComposer {
  /** 发送前逐个等待；取消或失败保留草稿，撤销、归档与 Stop 中止 signal。 */
  beforeSend?(request: ComposerSendRequest, signal: AbortSignal): Promise<'proceed' | 'cancel'>
  toolbar?: ComponentType<{ session: ComposerSession }>
  status?: { component: ComponentType<{ session: ComposerSession }>; visible(session: ComposerSession): boolean }
}
/** 外部应用（`ftai app --profile <名>` 起的进程）在桌面端的一半。 */
export interface FeatureExternalApp {
  /** 应用的 profile 名：`ftai app --profile` 给的名字。 */
  profile: string
}
/**
 * 画中画的画面源：一个会话里正被操控的窗口或标签，每个一张卡片（2.7 起）。
 * 画中画只写一份，各路画面源各写一个；插件经 `FeatureDefinition.viewSource` 交给应用。
 */
export interface AgentViewSource {
  /**
   * 订阅一个会话的卡片；卡片有增减或字段变化时整组推一次。返回取消订阅的函数。
   * 订阅时先同步推一次当前的整组（可能是空数组），画中画据此知道切回来的会话现有哪些卡片。
   */
  watch(sessionId: string, listener: (cards: readonly AgentViewCard[]) => void): () => void
}
/** 画中画里的一张卡片。 */
export interface AgentViewCard {
  /** 在这个画面源里唯一，且不会变。 */
  id: string
  /** 悬停时显示：应用名或网站域名。 */
  label: string
  /** 应用或网站图标的地址。 */
  icon?: string
  /** 画面宽高比（宽/高），未知时为 null。 */
  aspect: number | null
  /** 最近一次被操作的时刻（毫秒），叠放时最近的在最前。 */
  activeAt: number
  /** 本轮已结束，显示完成效果；退场计时归画中画核心。 */
  done: boolean
  /** 光标在画面里的位置（0～1）；pulse 每点击一次加 1；本轮结束为 null。 */
  cursor: { x: number; y: number; pulse: number } | null
  /**
   * 把画面挂进画中画给的容器，返回停止取流的函数。只有叠在最前的卡片会被挂上；容器只归画面源，画中画不往里放东西。
   * 挂上时算没有画面（画中画不显示这张卡片，收起成胶囊时照常显示胶囊）：画出第一帧后用 `onPicture` 交出显示画面的那个
   * video 或 canvas（在容器里），画面没了（取流失败、中途断了）交 null，重新画出来再交。卡片离开最前时，画中画先从交出的元素
   * 拷下最后一帧盖在容器上面，再调停止函数；停止之后再调 `onPicture` 不起作用。
   */
  mount(container: HTMLElement, onPicture: (picture: HTMLVideoElement | HTMLCanvasElement | null) => void): () => void
  /** 用户点画面：跳到被控的地方。 */
  focus(): void
}
/**
 * 菜单栏图标（托盘）菜单里插件的一块（2.8 起）：菜单最上面带子菜单的一行，照 Codex 菜单栏菜单的「Computer Use」。
 * 应用订阅它，内容变化时整份重建托盘菜单；用户点了子菜单里的一项，应用调 `select`。随功能撤销移除。
 */
export interface FeatureTrayMenu {
  /** 当前这一块；null 表示不显示。应用同步托盘时读取，按内容判断要不要重建菜单。 */
  getSnapshot(): FeatureTraySection | null
  /** 内容变化时通知（没变时不必通知）；返回取消订阅的函数。 */
  subscribe(listener: () => void): () => void
  /** 用户点了这一块里的某个普通项；`itemId` 是快照里那一项的 `id`。会话项由应用处理，不经过这里。 */
  select(itemId: string): void
}
/** 托盘菜单里插件的一块：一行文字、行左侧的图标与它的子菜单。只放纯数据，应用整份交给主进程画。 */
export interface FeatureTraySection {
  /** 这一行的文字，已按当前语言。 */
  label: string
  /**
   * 应用图标的 `data:image/` 地址，画在这一行左侧（多个时合成一张）；没有时为空数组。
   * 最多取前 3 个；不是 `data:image/` 地址或长度超过 65536 个字符的不算、不占名额；解不出的不画。
   */
  icons: readonly string[]
  /** 子菜单的各项，按顺序画。 */
  items: readonly FeatureTrayItem[]
  /** `items` 为空时子菜单里唯一的一项，灰色、点不了，已按当前语言。 */
  emptyLabel: string
  /**
   * 这一块正在进行（如有对话正在用电脑）：应用在菜单栏图标旁画一个进行中的圆点（照 Codex），任一块进行中就画。
   * 不给或为 false 时不算。只在 macOS 上画。
   */
  active?: boolean
}
/** 托盘菜单子菜单里的一项：插件自己处理的普通项，或由应用打开对话的会话项。 */
export type FeatureTrayItem = FeatureTrayActionItem | FeatureTraySessionItem
/** 普通项：文字由插件给，点了应用调 `select`，不唤起主窗口。 */
export interface FeatureTrayActionItem {
  kind: 'action'
  /** 在这一块里唯一；点了原样交回 `select`。 */
  id: string
  /** 已按当前语言。 */
  label: string
  /** false 时灰色、点不了。 */
  enabled: boolean
}
/** 会话项：文字「打开对话：<标题>」由应用按会话标题生成；点了应用调出主窗口并打开这个对话，不调 `select`。 */
export interface FeatureTraySessionItem {
  kind: 'session'
  sessionId: string
}
export interface FeatureDefinition {
  /** 功能标识；小写字母开头，后接小写字母、数字与单个连字符，重复时拒绝整份注册。 */
  id: string
  /** 功能名称的纯取值函数；文案来自本包 locale 元数据。 */
  name(): string
  /** 功能说明的纯取值函数；文案来自本包 locale 元数据。 */
  description(): string
  /** 随应用分发、不能关的功能（内置功能与送达通道）；不列在「功能与插件」页，设置页留在侧栏「通用」。 */
  alwaysOn?: boolean
  /** 返回 false 时「功能与插件」页不列出（如只对部分账号开放）；关掉的插件不注册，照常列出，用户仍能重新打开。变化时 invalidate。 */
  listed?: () => boolean
  /** 一级视图、导航及顶栏；主列组件不接收 props。 */
  view?: FeatureView
  /** 顶层模式（3.0 起）：自带侧栏列表与主页面，用户在窗口顶部切换。 */
  mode?: FeatureMode
  /** 命令、菜单及快捷键；状态影响 label/available 时显式 invalidate。 */
  commands?: readonly FeatureCommand[]
  /** 设置页；入口在能力中心「插件」Tab 的插件详情里（一方功能在「功能与插件」页这一行），使用公开的设置页组件组合。 */
  settings?: FeatureSettingsPage
  // 注册表不解释插件私有载荷，只把 parse/create 产出的值交回同一插件的组件。
  // 在这一处擦除不同插件的泛型；插件自己的 block/tab 定义仍可指定具体 D。
  /** 常驻标签组件接收 tab；关闭调用 dispose，功能撤销由插件清理资源。 */
  sidePanelTab?: FeatureSidePanelTab<any>
  /** 按语言解析 Markdown 代码块；组件接收 data，解析失败返回 null 保留原文。 */
  markdownBlocks?: readonly FeatureMarkdownBlock<any>[]
  /** 侧栏分组；行组件接收 groupId/open，数据由插件持有。 */
  sessionGroups?: FeatureSessionGroups
  /** 聊天标题栏插槽，不接收 props；通过公开 hook 读取当前会话。 */
  chatHeader?: ComponentType
  /** 输入工具条、状态与发送前钩子；按注册顺序消费。 */
  composer?: FeatureComposer
  /** 输入框里的插件斜杠命令，重名只跳过冲突项。 */
  slashCommands?: readonly FeatureSlashCommand[]
  /** 来源会话的局部浮层；遮挡时不可确认已展示。 */
  chatOverlay?: ComponentType<ChatOverlayProps>
  /** 聊天区摘要卡片里的区块，接收所在会话；外壳用 ChatSummarySection，没有内容时返回 null，不占位。 */
  chatSummary?: ComponentType<{ sessionId: string }>
  /** 会话驱动权判定；变化时显式 invalidate，撤销后不再驱动。 */
  sessionDriver?: FeatureSessionDriver
  /** 侧栏会话行的标记：`marks` 认领的会话空闲时在行尾画 `icon`（有状态时让位给状态）；变化时显式 invalidate。 */
  sessionMark?: FeatureSessionMark
  /** 移除项目时在确认框里加说明，移除后清掉功能自己的数据。 */
  projectRemoval?: FeatureProjectRemoval
  /** 这个功能是哪个外部应用在桌面端的一半；应用声明不列出的会话在桌面端打开时只读，提示里写功能名称，「打开」进它的视图。 */
  externalApp?: FeatureExternalApp
  /** 全局浮层；随功能撤销卸载。 */
  overlay?: ComponentType
  /** 应用横幅；随功能撤销卸载。 */
  banner?: ComponentType
  /** 侧栏底槽（账号与设置行正上方）的紧凑通知条；无内容时返回 null 不占位，随功能撤销卸载。 */
  sidebarNotice?: ComponentType
  /** 侧栏收起时挂在「展开侧栏」按钮上的克制提示圆点与悬停说明；变化时显式 invalidate。 */
  sidebarAttention?: () => { label: string; tone?: 'accent' | 'warning' } | null
  /** 导航栏底部组件；随功能撤销卸载。 */
  railFooter?: ComponentType
  /** 由应用运行时启动一次并持有返回的清理函数，不随组件 StrictMode 重挂重复启动。 */
  setup?(): () => void
  /** 画中画的画面源（2.7 起）：应用把它登记进画中画，随功能撤销移除；无人值守的轮次（本轮由定时任务发起）由应用不弹画中画。 */
  viewSource?: AgentViewSource
  /** 菜单栏图标菜单里的一块（2.8 起）：排在菜单最上面，块 id 是 `feature:<功能 id>`，随功能撤销移除。 */
  trayMenu?: FeatureTrayMenu
}
export interface FtaiFeatures {
  /** id 撞名拒绝整份；代码块语言撞名只跳过该块；撤销不会自动补上先前被拒的项。 */
  register(feature: FeatureDefinition): () => void
  /** 随调用方撤销，私有文案不保留到下一代插件。 */
  createMessageScope(messages: FeatureMessages): MessageScope
  /** 插件状态改变了 label/available/toolbar 等延迟取值时，显式通知插槽消费者。 */
  invalidate(): void
}
declare module 'cordis' { interface Context { ftaiFeatures: FtaiFeatures } }
