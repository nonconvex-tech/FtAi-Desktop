/** 只供一方插件的内部 React 接口；不发布，不向第三方模板开放。 */
import type { Context } from 'cordis'
import type { ComponentPropsWithoutRef, ComponentType, ForwardRefExoticComponent, HTMLAttributes, ReactElement, ReactNode, RefAttributes } from 'react'

// ── 新对话的默认权限 ────────────────────────────────────────────────────────

/** 新对话的权限模式：请求批准 / 替我审批 / 完全访问。 */
export type PermissionMode = 'request' | 'autoReview' | 'full'

// ── 应用更新 ────────────────────────────────────────────────────────────────

/** 后端更新决策要求的动作：`forced` 下载完成后只能重启。 */
export type UpdateAction = 'none' | 'optional' | 'forced'

/** 用户选的更新通道；`unset` 跟随身份（内部用户在灰度池里）。 */
export type UpdateChannelPreference = 'unset' | 'stable' | 'beta'

/** 一次检查找到的新版本。 */
export interface AppUpdateCheck {
  version: string
  currentVersion: string
  action: UpdateAction
  /** manifest 的 notes。 */
  releaseNotes?: string | null
  /** 整份 manifest，按语言与身份挑说明用。 */
  rawJson?: unknown
}

export interface AppUpdateProgress {
  /** 安装包总字节数。 */
  total: number
  /** 已下载的字节数。 */
  transferred: number
}

/** 宿主当前活跃任务摘要，用于重启前的任务保护与「等待完成后重启」。 */
export interface AppUpdateHostWorkStatus {
  idle: boolean
  activeSessions: number
  activeTerminals: number
  pendingInteractions: number
  remoteControlConnected: boolean
}

/** 静默更新失败记录摘要，供界面判断是否应立即提示重试。 */
export interface AppUpdateStealthStatus {
  lastInstallFailedVersion: string | null
  failedVersions: Record<string, number>
}

/** 构建期随客户端包固化的本版本更新说明（按语言与内部身份区分）。 */
export interface AppBundledReleaseNotes {
  readonly notesLocalized: Readonly<Record<string, string>>
  readonly notesLocalizedInternal?: Readonly<Record<string, string>>
}

/** 主进程里的应用更新器。更新源只由主进程按后端决策决定，这里不能指定。失败时拒绝。 */
export interface AppUpdater {
  /** 检查更新；已是最新（含开发版跳过检查）时为 null。 */
  check(): Promise<AppUpdateCheck | null>
  /** 告诉主进程「是不是内部用户」与通道偏好，下一次检查按它选通道。 */
  setIdentity(identity: { isInternal: boolean; channelPreference: UpdateChannelPreference; autoDownload?: boolean }): Promise<void>
  /** 下载最近一次检查到的版本；进度经 `onDownloadProgress` 推来。 */
  download(): Promise<void>
  /** 开始安装：安装器在退出应用时完成安装并拉起新版本，返回只表示安装序列已启动。 */
  install(): Promise<void>
  /** 当前网络是否按量计费或是热点；是的话不该静默下载。 */
  isMeteredNetwork(): Promise<boolean>
  /** 查询宿主活跃任务状态（缺省视为已空闲，保持测试与旧宿主兼容）。 */
  getHostWorkStatus?(): Promise<AppUpdateHostWorkStatus>
  /** 查询静默更新失败状态摘要（缺省视为无失败记录）。 */
  getStealthStatus?(): Promise<AppUpdateStealthStatus>
  /** 接应用菜单的「检查更新」。只在主界面在用时交过来，其余时候由主进程自己的「更新与反馈」接。@returns 撤销。 */
  onMenuCheck?(handler: () => void): () => void
  /** @returns 取消订阅。 */
  onDownloadProgress(handler: (progress: AppUpdateProgress) => void): () => void
}

/** 埋点属性的值。 */
export type TrackingValue = string | number | boolean | null
export interface AppAccount {
  readonly user: Readonly<{ id: string; name: string; email: string; activeCompanyId: string | null; avatar?: string; signature?: string | null }> | null
  readonly internal: boolean
  /** 空串清除签名；卸载、切换主体后的旧 hook 拒绝新调用，不自动重试。 */
  updateSignature(signature: string): Promise<void>
  /** 打开登录（在浏览器里完成，同设置里的「登录」）：给「登录后才能用」的功能一个出路。已登录、应用没有账号功能时什么也不做。 */
  signIn(): void
}
export interface AppPermissionPreference {
  readonly mode: PermissionMode
  readonly ready: boolean
  /** 只记新会话默认值，不修改已有会话；沿用 session:permission-mode。 */
  remember(mode: PermissionMode): Promise<void>
}

/** 显式转正已有会话；卸载后拒绝新操作，不向插件公开 Session 或服务。 */
export declare const useEnsureHostSession: () => (sessionId: string) => Promise<void>

export declare const InternalUserMark: ComponentType

/** 功能关着时的说明卡：这是什么、开启后会怎样、一个开启按钮。自己接管关闭页（`renderWhenOff`）的插件用它，与应用画的关闭页相同。 */
export declare const FeatureOffCard: ComponentType<{
  icon?: ComponentType<{ className?: string | undefined }> | undefined
  description: string
  /** 开启后会怎样，逐条写。 */
  notice?: readonly string[]
  action: ReactNode
}>

export interface RowFrameProps extends HTMLAttributes<HTMLElement> {
  /** `button` 是整行可点的行，悬停时变色。 */
  as?: 'div' | 'li' | 'button'
  /** 只有一行标题，收紧高度。 */
  single?: boolean
  /** 要用户处理的行，整行铺警示底色。 */
  attention?: boolean
}
/** 卡片里一行的外框，高度与内边距同 `SettingsRow`。标题加控件的行用 `SettingsRow`，行首另有布局时用它。 */
export declare const RowFrame: ComponentType<RowFrameProps>

/** 卡片里并排的几格基本信息，各格等宽，窄窗口改为逐行；里面只放 {@link Fact}。 */
export declare const Facts: ComponentType<{ children: ReactNode }>
/** 一格基本信息：标签在上、值在下。值只有一行，放不下会截断，说明文字不要放在这里；`hint` 是标签后的补充，如统计口径。 */
export declare const Fact: ComponentType<{ label: string; hint?: string; children: ReactNode }>

/** 时间范围的快捷档位，自然日按北京时间划分，一周从周一开始。 */
export type DateRangePreset = 'today' | 'last7Days' | 'thisWeek' | 'last30Days' | 'thisMonth'
/** 快捷档位，或北京时间的自定义起止（两端都含，写法同日期输入框）。 */
export type DateRange = DateRangePreset | { start: string; end: string }
/** 换算成查询用的毫秒时间戳：起点含、终点不含，终点不晚于 `now`。 */
export declare const resolveDateRange: (range: DateRange, now: number) => { start: number; end: number }
/** 时间范围选择：快捷档位加自定义起止。`precision` 默认到天。 */
export declare const DateRangePicker: ComponentType<{
  value: DateRange
  onValueChange(value: DateRange): void
  presets: readonly DateRangePreset[]
  precision?: 'day' | 'second'
  className?: string
}>

/** 下拉单选。`md` 高 32px，与按钮、输入框同档。 */
export declare const Select: ComponentType<Omit<ComponentPropsWithoutRef<'button'>, 'value' | 'defaultValue' | 'onChange' | 'children'> & {
  options: { value: string; label: string }[]
  value?: string
  /** 选中与当前值不同的选项时回调新值。 */
  onValueChange?(value: string): void
  /** 当前值不在选项里时显示。 */
  placeholder?: string
  size?: 'sm' | 'md'
}>
/** 表单字段：标签、控件与说明。children 为函数时收到控件要用的 id；`compact` 用于展开区里的次级字段。 */
export declare const Field: ComponentType<{
  label: string
  hint?: string
  compact?: boolean
  className?: string
  children: ReactNode | ((id: string) => ReactNode)
}>

/** 详情里的一组键值，两列排布；里面只放 {@link DetailItem}。 */
export declare const DetailList: ComponentType<{ title: string; children: ReactNode }>
/** 一项键值，没有值时整项不显示。`wide` 占满一行；`copy` 给出时带复制按钮，复制的是它。 */
export declare const DetailItem: ComponentType<{ label: string; wide?: boolean; copy?: string | undefined; children: ReactNode }>
export declare const CopyButton: ComponentType<{ text: string }>

export interface RecordListProps {
  /** 筛选栏，排在列表上方。 */
  filters: ReactNode
  /** 列表顶部的统计，放 {@link Facts}；不适用时不给。 */
  stats?: ReactNode
  /** 中间几列与金额列的列名；不给时不画表头。 */
  columns?: { cells: readonly string[]; amount: string } | undefined
  /** 每条一个 {@link RecordRow}；null 表示第一页还没读到。 */
  rows: readonly ReactNode[] | null
  empty: string
  /** 第一页读取失败时整块显示的内容。 */
  problem?: ReactNode
  /** 接着往下读时的失败原因，已读到的保留。 */
  moreProblem?: string | undefined
  hasMore: boolean
  loading: boolean
  onLoadMore(): void
}
/** 使用记录页的列表：筛选栏、统计、表头、各行与「加载更多」，与 Credits 使用记录同一套版式。 */
export declare const RecordList: ComponentType<RecordListProps>

export interface RecordRowProps {
  title: string
  /** 标题后的状态标记。 */
  badge?: ReactNode
  /** 标题后的次要文字，放不下时先截它。 */
  subject?: string | null
  /** 第二行的几项说明，空的不显示。 */
  facts: readonly (string | null | undefined | false)[]
  /** 与表头对应的中间几列，没有时给 null；`inline` 是窄窗口写进第二行时的完整说法。 */
  cells?: readonly ({ value: string; note?: string | null; inline: string } | null)[]
  /** `text` 是列表上的写法，`full` 悬停时显示；收入用绿色。 */
  amount?: { text: string; full: string; income: boolean } | null
  onOpen(): void
}
/** 一条记录，整行点开详情。 */
export declare const RecordRow: ComponentType<RecordRowProps>

export interface RecordDetail {
  title: string
  badge?: ReactNode
  time: Date
  /** 完整精度的金额；不涉及金额时不给。 */
  amount?: { text: string; income: boolean } | null
  /** 分组的键值，放 {@link DetailList}。 */
  children: ReactNode
}
/** 单条记录的详情弹窗，`record` 为 null 时关闭。 */
export declare const RecordDialog: <T>(props: {
  record: T | null
  detail(record: T): RecordDetail
  onClose(): void
}) => ReactElement

/** 这个功能的页标题旁该不该放 {@link InternalUserMark}：远程开关的受众只有内部用户，且当前是内部用户。 */
export declare const useInternalFeatureMark: (featureId: string) => boolean

/** 受远程开关管控的能力键（宿主登记的，不是插件行，如 `@ftai/market-us`）此刻开没开放；没登记或结果还没到时为 false。 */
export declare const useCapabilityAvailable: (key: string) => boolean

/** 打开这个功能在「功能与插件」里的详情页（启用开关在那里），用于「不需要时可在设置里关闭」这类提示的入口。 */
export declare const useOpenFeatureDetail: () => (featureId: string) => void

export interface StartChatOptions {
  /** 省略时沿用当前对话的项目；当前对话没有项目，或在远程设备上时，在本机「对话」下新建。传 `null` 一律在本机「对话」下新建。 */
  readonly projectId?: string | null
  /**
   * 是否跳过用户确认直接发出这段话，默认 `false`。
   * 原则上插件不得在用户未明确知情时自动触发会产生模型费用的调用；仅当交互已明确告知即将发送时才传 `true`。
   */
  readonly autoSend?: boolean
}

/**
 * 新建对话并切到聊天页。默认（`autoSend: false`）只把内容填入输入框并聚焦，等待用户补充或按下发送；
 * 传入 `{ autoSend: true }` 时立即发出，发不出去时内容留在输入框。应用未就绪或组件已卸载时返回 false。
 */
export declare const useStartChat: () => (content: string, options?: StartChatOptions) => boolean

/**
 * 把一句话填进指定会话的输入框并聚焦，不发送；已有的文字保留，另起一行接在后面，末尾已经是这句时不重复填。
 * 给了 `paths`（本机绝对路径）时同时加为附件，加不上的由应用提示。
 * 会话还没载入、已归档或组件已卸载时返回 false。只写草稿，读不到输入框里的内容。
 */
export declare const useFillComposer: () => (sessionId: string, text: string, paths?: readonly string[]) => boolean

/** 新建一个还没发消息的对话并切过去，返回它的 id，内容由用户自己输入。应用未就绪或组件已卸载时返回 null。 */
export declare const useNewChat: () => () => string | null

/**
 * 托管会话的视图（`view.session`）主列里的对话：显示视图此刻托管的会话，与首页打开同一会话时完全同步（输入、运行状态、已读）；
 * 看得见就标已读；没有托管的会话时不画。只在声明了 `view.session` 的视图里用。
 * `header` 画在对话开头、第一条消息之前，`replyFooter` 画在最后一条回复的正文之后，`footer` 画在最后一条消息之后，都随对话滚动；`interruptedAction` 跟在最后一条消息的中断标记
 * （「已停止生成」等）后面；`status` 是输入框上方状态卡里的一行，不随对话滚动，给了时代替这条会话的待办清单。都只出现在这条会话里。
 * 给 `sessionId` 时画指定的会话，可以与托管的那条同时显示；右栏与主列快捷键仍跟着托管的那条。`summary` 为 false 时不画摘要卡片（视图自己有侧栏时）。
 * `timestamps` 在消息上方居中常显发送时间，紧跟提问的回复不重复写。
 */
export declare const SessionChat: ComponentType<{ sessionId?: string; summary?: boolean; header?: ReactNode; replyFooter?: ReactNode; footer?: ReactNode; interruptedAction?: ReactNode; status?: ReactNode; timestamps?: boolean }>

/** 一条会话此刻的状态标（运行中、待输入、待审批、出错、未读），与首页侧栏这条会话的标记一致；空闲时不画。 */
export declare const SessionStatusMark: ComponentType<{ sessionId: string }>

// ── 对话正文与过程行（给内容不是本机会话的页面）──────────────────────────────
//
// 本机会话用上面的 `SessionChat`。下面这些只画传入的内容，不读会话、不存状态，展开与否由调用方给；
// 外观与首页对话共用一套实现，行高、灰度、圆角不在插件里另写。

/**
 * 公开的 `MarkdownView` 加上对话正文要的两项，净化与链接处理相同，不读本机图片。
 * `streaming`：正文还在生成，未写完的代码块先不高亮，表格按钮隐藏但占位，生成结束后传 `false`；
 * `tableActions`：表格带复制、下载按钮，缺省不带；
 * `onLinkClick`：点链接（含中键）时先调用，参数是链接原文，可能是网址，也可能是本机路径。返回 `true` 表示已接管，
 * 应用不再打开；其余返回值照常走应用的链接处理。正文不是在本机写的时，应拦下指向本机文件的链接。
 */
export declare const PluginMarkdown: ComponentType<{ source: string; allowRemoteImages?: boolean; streaming?: boolean; tableActions?: boolean; className?: string; onLinkClick?(href: string): boolean | void }>

/** 用户消息的气泡。`collapsed` 限高并在底部渐隐；`footer` 放展开按钮，不受限高影响。 */
export declare const UserMessageBubble: ComponentType<{ collapsed?: boolean; footer?: ReactNode; children: ReactNode }>

/** 一条回复里依次排开的正文与过程行，相邻的过程行自动收紧。 */
export declare const TranscriptFlow: ComponentType<{ children: ReactNode }>

/** 一个过程行连同它的展开区：先放 `TranscriptRow`，展开时后面接 `TranscriptRowDetails` 或 `TranscriptRowList`。 */
export declare const TranscriptRowHost: ComponentType<Omit<ComponentPropsWithoutRef<'div'>, 'className'>>

export interface TranscriptRowProps {
  /** 收起的一组步骤用 `group`：进行中不额外变淡。 */
  kind?: 'item' | 'group'
  running?: boolean
  /** 失败时只有图标与动词标红。 */
  error?: boolean
  /** 给了就是可展开的行，行尾带箭头；只给 `onClick` 不带箭头；都不给则不可点。 */
  open?: boolean
  onClick?(): void
  /** 箭头平时只在指针经过或键盘聚焦时出现；为 `true` 时常显。 */
  chevronVisible?: boolean
  title?: string
  children: ReactNode
}
/** 过程行（思考、搜索、调用工具，或收起的一组步骤）。内容用下面的图标、动词、标题与元信息拼。 */
export declare const TranscriptRow: ComponentType<TranscriptRowProps>
/** 行首图标，颜色随行。 */
export declare const TranscriptRowIcon: ComponentType<{ icon: ComponentType<{ className?: string | undefined }>; spinning?: boolean }>
/** 动词前缀（「已读取」「运行失败」）。 */
export declare const TranscriptRowVerb: ComponentType<{ children: ReactNode }>
/** 行的主文字，超长省略。`code` 用于命令、工具名等标识符；`sentence` 把英文摘要的句首字母大写。 */
export declare const TranscriptRowTitle: ComponentType<{ code?: boolean; sentence?: boolean; children: ReactNode }>
/** 步数、耗时等元信息：默认在指针经过或键盘聚焦整行时显现，始终占位；`visible` 常显。 */
export declare const TranscriptRowMeta: ComponentType<{ visible?: boolean; children: ReactNode }>
/** 单个过程行的展开区：左侧一条细轨。 */
export declare const TranscriptRowDetails: ComponentType<{ children: ReactNode }>
/** 一组步骤的展开区：各步骤行依次排列。 */
export declare const TranscriptRowList: ComponentType<{ children: ReactNode }>

/** 展开区里的凹槽卡片，里面放若干 `TranscriptCardSection`；`error` 描红边。 */
export declare const TranscriptCard: ComponentType<ComponentPropsWithoutRef<'div'> & { error?: boolean }>
/** 卡片里的一段；内容可能很长时由 `className` 限高并在段内滚动。 */
export declare const TranscriptCardSection: ComponentType<{ className?: string; children: ReactNode }>
/** 段落小标题（「参数」「结果」）。 */
export declare const TranscriptCardLabel: ComponentType<{ children: ReactNode }>
/** 参数、返回内容等原文，等宽字体。 */
export declare const TranscriptCode: ForwardRefExoticComponent<ComponentPropsWithoutRef<'pre'> & { error?: boolean } & RefAttributes<HTMLPreElement>>
/** 给人看的说明：`error` 是失败原因，`hint` 是无输出、已截断这类提示。 */
export declare const TranscriptText: ComponentType<ComponentPropsWithoutRef<'p'> & { tone?: 'error' | 'hint' }>

export interface SidebarRowProps extends ComponentPropsWithoutRef<'button'> {
  /** 当前选中的条目：强档底色，并标 `aria-current="page"`。 */
  active?: boolean
  /** 标题下还有第二行：高度随内容，至少一行高，内容顶对齐。 */
  multiline?: boolean
  /** 行内最后一个 `span` 的溢出方式：默认省略号；`clip` 只裁切不出省略号；`none` 不管，由子元素自己处理。 */
  overflow?: 'ellipsis' | 'clip' | 'none'
}
/** 侧栏顶部的一行：左边标题、右边图标操作。插件在侧栏中部的列表用 `compact`（32px 高）。 */
export declare const SidebarHeader: ComponentType<ComponentPropsWithoutRef<'div'> & { compact?: boolean }>
/** 主窗口侧栏里的一行，与首页侧栏的导航、项目、会话行同一个组件；`className` 只放布局，不改高度、圆角、颜色与字号。 */
export declare const SidebarRow: ForwardRefExoticComponent<SidebarRowProps & RefAttributes<HTMLButtonElement>>
export interface IconButtonProps extends ComponentPropsWithoutRef<'button'> {
  /** 按钮尺寸：`sm` 24px、`md` 28px（默认）、`lg` 32px。图标大小跟着档位走，不另写。 */
  size?: 'sm' | 'md' | 'lg'
  /** 图标后带数字或短文字时放开宽度，高度不变。 */
  wide?: boolean
  /** 它对应的页面正开着。 */
  active?: boolean
}
/**
 * 三级图标按钮，与主窗口的窗口栏、侧栏头部与底栏、面板工具栏里的同一个组件；`className` 只放布局，不改尺寸、圆角与颜色。
 * 放进 `railFooter` 槽位的入口用 `lg`。
 */
export declare const IconButton: ForwardRefExoticComponent<IconButtonProps & RefAttributes<HTMLButtonElement>>
/** 侧栏里整行就是折叠开关的分区标题，与首页侧栏的分区头同一个组件。 */
export declare const SidebarSectionButton: ForwardRefExoticComponent<ComponentPropsWithoutRef<'button'> & RefAttributes<HTMLButtonElement>>

// ── 远程设备（设备中心）────────────────────────────────────────────────────

/** 这台电脑当控制端连着的一台设备的连接状态。 */
export type ConnectedDeviceStatus =
  | { kind: 'connecting' }
  /** 等对方确认：把验证码给用户，到那台设备上输入；`expiresAt` 是它失效的毫秒时间戳。用 {@link DevicePairing} 显示。 */
  | { kind: 'pairing'; code: string; expiresAt: number }
  | { kind: 'ready' }
  /** `reason` 是应用按当前语言写好的失败原因；`retrying` 为真时正在自动重连，`retryAt` 为下次重连的毫秒时间戳。 */
  | { kind: 'failed'; reason: string; retrying: boolean; retryAt?: number }

/** 设备上要用户处理的一个问题：命令沙箱没装或用不了、开机自启没设置或无人登录时不生效。 */
export interface ConnectedDeviceIssue {
  readonly kind: 'sandboxMissing' | 'sandboxUnusable' | 'autostartNeedsLinger' | 'autostartOff'
  /** 在那台设备的终端里运行的修复命令，用 {@link CommandBox} 显示；没有一条命令能修好的为 null。 */
  readonly command: string | null
}

export interface ConnectedDevice {
  readonly id: string
  /** 设备名；没有名字时是应用的「未命名设备」。 */
  readonly name: string
  /** 设备的系统名（`macos`、`linux`、`windows`），用来选图标；不知道时为空串。 */
  readonly os: string
  /** 设备的架构名（`aarch64`、`x86_64`）；不知道时为空串。 */
  readonly arch: string
  /** 被控端宿主版本号：连上前是账号登记里的，连上后是它自己报的；都没有时为 null。 */
  readonly appVersion: string | null
  /** 被控端局域网 IP（经 E2E 通道传回）；未知时为 null。 */
  readonly localIp: string | null
  /** 是否以无界面命令行守护进程（unattended）方式运行。 */
  readonly unattended: boolean
  /** 要用户处理的问题（只有 Linux 服务器会报）；没有问题、没连上或对方是旧版时为空。 */
  readonly issues: readonly ConnectedDeviceIssue[]
  /** 最近一次连接就绪的毫秒时间戳；未就绪时为 null。 */
  readonly connectedAt: number | null
  /** 该设备上已登记的项目数。 */
  readonly projectCount: number
  /** 该设备上可见的对话数。 */
  readonly sessionCount: number
  readonly status: ConnectedDeviceStatus
  /** 这台设备上待审批、待输入与出错的对话数；没连上时为 0。 */
  readonly pending: number
}

export interface ConnectedDevices {
  /** 这台电脑能不能控制别的设备；不能时（宿主上没有远程控制、管理端判为不可用）不显示这一段。 */
  readonly supported: boolean
  /** 本机是否支持页内「添加 Linux 服务器」向导。 */
  readonly canAddServer: boolean
  /** 用户加过的设备，按加入的先后。 */
  readonly devices: readonly ConnectedDevice[]
  /** 读加过的设备失败了：这时 `devices` 为空不代表没加过，给 {@link reload} 重读。 */
  readonly loadFailed: boolean
  /** 重读加过的设备。 */
  reload(): void
  /** 打开应用的「添加远程设备」对话框。 */
  add(): void
  /** 打开应用的「添加新的 Linux 服务器」引导。 */
  addServer(): void
  /** 立即重连（停下的与正在退避的都是）；等配对的重新发起，换新的验证码；连着的断开重来，重新读取它的状况。 */
  retry(id: string): void
  /** 移除这台设备：先弹应用的确认框，确认后断开，它的项目与对话从侧栏消失（那台设备上的不动），结果由应用提示。 */
  remove(id: string): void
  /** 回到聊天页，打开这台设备上最近的一条对话，没有时新建一条；侧栏切到「按设备」并滚到这台设备。 */
  openChat(id: string): void
  /** 在这台远程设备上打开「添加远程项目」路径输入框。 */
  openProject(id: string): void
  /** 回到聊天页并在这台远程设备上新建一条对话。 */
  newChat(id: string): void
}

/**
 * 等一台设备确认配对时的说明：验证码、剩余时间与怎么确认，与侧栏、接入服务器的向导同一份。Linux 与后台服务没有界面，
 * 给出可以复制的终端命令（按 `appVersion` 选它认得的那一条）；其余请用户在那台设备上输入验证码并允许。
 */
export declare const DevicePairing: ComponentType<{
  device: { name: string; os: string; unattended?: boolean; appVersion?: string | null }
  code: string
  expiresAt: number
}>

/** 要用户在终端里运行的一条命令，带复制按钮；复制失败时在下面说明。 */
export declare const CommandBox: ComponentType<{ command: string }>

/** 订阅这台电脑连着的远程设备（侧栏的设备分组同一份），以及添加、重试、移除、定位、项目与新建对话操作。 */
export declare const useConnectedDevices: () => ConnectedDevices

/** 同账号下可以直接加进来的一台设备。 */
export interface AddableDevice {
  readonly id: string
  /** 设备名；没有名字时是应用的「未命名设备」。 */
  readonly name: string
  /** 同 {@link ConnectedDevice.os}。 */
  readonly os: string
  /** 芯片架构；服务端未返回时为空串。 */
  readonly arch: string
  /** 登记的宿主版本号；未知时为 null。 */
  readonly appVersion: string | null
  /** 服务端此刻登记的在线状态。 */
  readonly online: boolean
  /** 最近一次在线的毫秒时间戳；未知时为 null。 */
  readonly lastOnlineAt: number | null
}

export interface AddableDevices {
  /** 同账号登记、不是这台电脑也还没加过的设备（在线在前、离线在后）；正在读取或读不出来时为 null（看 {@link failed}）。 */
  readonly devices: readonly AddableDevice[] | null
  /** 读不出来：不是「没有」，给重试（{@link reload}）。 */
  readonly failed: boolean
  /** 正在加的那一台；加完（成功或失败，失败由应用提示）后为 null。 */
  readonly adding: string | null
  /** 正在从账号列表注销的那一台离线设备；完成后为 null。 */
  readonly deleting: string | null
  /** 加进侧栏并开始连接；正在加或删一台时不接新的。 */
  add(id: string): void
  /** 从当前账号的设备列表注销一台离线设备；成功返回 true，失败返回 false。 */
  deleteDevice(id: string): Promise<boolean>
  /** 重新读一次。 */
  reload(): void
}

/** 挂上时读一次同账号可以加的设备，加过的设备变化时重读；只在要显示它们的地方用（每次挂上都会请求宿主）。 */
export declare const useAddableDevices: () => AddableDevices

/** 「设备」专属页内嵌的保活「添加 Linux 服务器」向导面板。 */
export interface ServerSetupPanelProps {
  onSwitchToAccountDevices?: () => void
  /** 接入完成后，用户去那台服务器上对话了（面板已经打开新对话）。 */
  onDone?: () => void
}
export declare const ServerSetupPanel: ComponentType<ServerSetupPanelProps>

/** 订阅页内「添加 Linux 服务器」向导是否正处于进行中（接入完成后不算），以及取消该轮向导的方法。 */
export declare const useServerSetupSession: () => { readonly active: boolean; cancel(): void }

/**
 * Chrome 扩展分组：一行「Google Chrome」，右侧是状态与当前唯一的安装途径，装好后是「管理」（详情页由核心画）。
 * 只给电脑操控的设置页画在页面最下面；扩展的状态由核心的页面准备好交下来，在别的页面里什么也不画，管理端没开放 Chrome 扩展时也不画。
 */
export declare const ChromeExtensionGroup: ComponentType

/** 订阅某个功能专属视图当前是否正处于主工作区前台展示（未打开设置覆盖层）。 */
export declare const useFeatureViewActive: (featureId: string) => boolean

/** 回到首页聊天视图。 */
export declare const useOpenHome: () => () => void

// ── 会话活动（来源卡片用）────────────────────────────────────

/** 用户发出的附件。`path` 是发送时的本机路径，从历史还原时为空，文件在宿主附件库里。 */
export interface SessionAttachment {
  kind: 'file' | 'image'
  name: string
  path: string
  hostAttachment?: { sessionId: string; attachmentId: string }
}

/** 会话里发生的一件事：用户消息、一次联网搜索或一次工具调用，按发生的先后排列。 */
export type SessionActivity =
  | { kind: 'message'; text: string; attachments: readonly SessionAttachment[] }
  | { kind: 'search'; queries: readonly string[]; results: readonly { url: string; title?: string }[] }
  | {
      kind: 'tool'
      /** 模型看到的工具名，MCP 工具是 `mcp__<服务器>__<工具>`。 */
      tool: string
      arguments: unknown
      status: 'inProgress' | 'completed' | 'failed'
      /** 工具写给界面的内容，格式归工具所有。 */
      meta?: unknown
      /** 工具结果的文本。 */
      output?: string
    }

/** 要打开的文件：工作区或本机的路径，或用户发出的附件。 */
export type SessionFile =
  | { attachment: SessionAttachment; path?: undefined; directory?: undefined }
  | { attachment?: undefined; path: string; directory: boolean }

export interface SourceLabels {
  /** 数据源的名字，取已安装包当前语言的名称；没装时是 id。 */
  dataSource(id: string): string
  /** 数据源里条目的标题；目录还没到或查不到时为 null。 */
  dataNode(sourceId: string, nodeId: string): string | null
  /** MCP 服务器的名字：服务器自报的标题，否则是配置里的名字。 */
  mcpServer(name: string): string
}

/** 一个会话的用户消息与工具调用，历史与实时同一来源；没有变化时返回同一个引用，流式的正文不算变化。 */
export declare const useSessionActivity: (sessionId: string) => readonly SessionActivity[]

/** 来源的显示名；`catalogsFor` 里已安装的数据源按需加载目录，供 `dataNode` 用。 */
export declare const useSourceLabels: (catalogsFor?: readonly string[]) => SourceLabels

/** 打开来源里的文件，打不开时返回 false。 */
export declare const useOpenSessionFile: () => (sessionId: string, file: SessionFile) => Promise<boolean>

/** 对话是否属于项目。不属于项目的对话跑在应用的默认目录里，目录不是用户选的。 */
export declare const useSessionInProject: (sessionId: string) => boolean

/** 打开文件选择，选中的文件进这个对话的输入框，失败由应用提示。已归档的对话没有输入框，为 null。 */
export declare const useAttachFiles: (sessionId: string) => (() => void) | null

/** 打开 macOS 的「完全磁盘访问」系统设置页；打不开时 reject。 */
export declare const openFullDiskAccessSettings: () => Promise<void>

/** 让用户选一个文件夹；取消时为 undefined，对话框打不开时 reject。 */
export declare const chooseDirectory: (title: string) => Promise<string | undefined>

export declare const usePermissionPreference: () => AppPermissionPreference

/** 与应用共用同一主进程更新器；不提供更新源、主进程或通用 IPC。 */
export declare const appUpdater: AppUpdater | null

/** 构建期固化在当前版本包内的双语更新说明；对应版本在 CHANGELOG 中无条目时为 null。 */
export declare const appReleaseNotes: AppBundledReleaseNotes | null

/** 只读订阅当前主体的内部身份；不暴露账号 store 或修改账号的操作。 */
export declare const useInternalUser: () => boolean

/** 仅在组件内订阅；公司变化也是主体变化，插件必须作废旧主体请求。 */
export declare const useAccount: () => AppAccount

export declare const flushLogs: () => Promise<void>

export declare const track: (featureId: string, name: string, properties?: Record<string, string | number | boolean | null>) => void

// ── 辅助小窗 ────────────────────────────────────────────────────────────────

/** 把主窗口拉到前台并聚焦（从最小化恢复、从托盘显示）。供小窗里「在主窗口打开」类操作使用；失败时拒绝。 */
export declare const showMainWindow: () => Promise<void>

export interface AuxWindowSize {
  width: number
  height: number
  minWidth?: number
  minHeight?: number
  /** 最大宽度；不给时不限，可拖到屏幕宽。高度不设上限。 */
  maxWidth?: number
}

export interface AuxWindowProps {
  /** 打开它的功能；窗口名按功能 id 隔开。 */
  featureId: string
  /** 功能内的窗口名：同名的窗口只开一个。 */
  name: string
  title: string
  /** 打开时的尺寸（逻辑像素）。位置与大小不记，每次打开都回到这个尺寸，位置由系统决定。 */
  size: AuxWindowSize
  /** 是否置顶，缺省 true。每次打开都是置顶，变了即切换；取消时 Windows 上小窗出现在任务栏、可以最小化。 */
  alwaysOnTop?: boolean
  /** 窗口被用户或系统关掉；调用方据此卸载组件。 */
  onClose(): void
  children?: ReactNode
}

/**
 * 独立的系统小窗：可拖到主窗口外、默认置顶（见 alwaysOnTop）、无边框（标题栏、拖动区 `-webkit-app-region: drag` 与关闭按钮由 children 自己画）。
 * 挂载即打开、卸载即关闭；children 由主窗口这棵 React 树渲染，状态与订阅共用，弹层挂在小窗里。
 * 要跟随功能而不是某个页面常驻时，挂在功能的 `overlay` 上。读窗口尺寸、监听按键时用元素的 `ownerDocument`，不用全局 `window`。
 */
export declare const AuxWindow: ComponentType<AuxWindowProps>

/** 把已开的小窗（同一 featureId 与 name）叫到最前并聚焦（由主进程调整窗口层级）；没开时返回 false，不会替调用方打开。 */
export declare const focusAuxWindow: (featureId: string, name: string) => boolean

// ── 可选内部 SSO 与宿主核心调用 ─────────────────────────────────────────────

/** 本机 SSO 状态（仅含非敏感元数据）。 */
export interface InternalSsoStatus {
  connected: boolean
  username?: string
  email?: string
  obtainedAt?: number
}

/** 单条已授权 origin 的连通性探测结果（结论已由应用按当前语言翻译）。 */
export interface InternalSsoProbeSummary {
  readonly verdictText: string
  readonly proxyRelated: boolean
}

/** 账号设置页内部 SSO 区块的受控属性：主应用维护共享状态与动作，SSO 插件负责文案与界面渲染。 */
export interface InternalSsoAccountSectionProps {
  readonly status: InternalSsoStatus
  readonly state: 'idle' | 'connecting' | 'disconnecting'
  readonly origins: readonly string[]
  readonly originsSaving: boolean
  readonly probes: Readonly<Record<string, InternalSsoProbeSummary>>
  readonly probing: ReadonlySet<string>
  readonly locale: string
  /** 当前账号主体键，变化时用于重置弹窗等局部临时状态。 */
  readonly identityKey: string
  connect(): void
  disconnect(): void
  cancel(): void
  setOrigins(origins: string[]): Promise<boolean>
  probe(origin: string): void
  openNetworkSettings(): void
}

/** 内部 SSO 插件向应用注册的适配器；未注册时账号页、授权引导与数据源页自动隐藏对应区块。 */
export interface InternalSsoAdapter {
  /** 可选的连通性探测默认地址（供网络设置页内部用户快捷填入）。 */
  readonly defaultNetworkTestUrl?: string
  /** 可选的账号设置页企业 SSO 区块组件（渲染连接状态、可访问服务名单与添加弹窗）。 */
  readonly AccountSection?: ComponentType<InternalSsoAccountSectionProps>
  /** 可选：连接、断开成功后的提示（按当前语言），与区块里对这项功能的叫法一致；不给时用应用的通用说法。 */
  notice?(event: 'connected' | 'disconnected'): string
  status(): Promise<InternalSsoStatus>
  origins(): Promise<string[]>
  setOrigins(origins: string[]): Promise<string[]>
  connect(): Promise<InternalSsoStatus>
  cancel(): Promise<void>
  disconnect(): Promise<InternalSsoStatus>
}

/** 注册内部 SSO 适配器，返回撤销函数（随插件代际释放）。 */
export declare const registerInternalSso: (adapter: InternalSsoAdapter) => () => void

/** 在应用内授权窗口打开 OAuth/SSO 授权页并截获回调查询串。 */
export interface AuthWindowPage {
  authorizeUrl: string
  callbackPrefix: string
  /** 窗口标题，替代授权页自己的标题；由插件按当前语言给出。 */
  title: string
}

export declare const authorizeInWindow: (page: AuthWindowPage) => Promise<string>
export declare const cancelAuthWindow: () => Promise<void>

/** 宿主协议调用失败的标准形状。 */
export interface HostCoreError {
  code: string
  message: string
  details?: Record<string, unknown>
}

export type HostCoreResult<T> = { ok: true; value: T } | { ok: false; error: HostCoreError }

/** 调用 Rust 宿主的核心协议方法（如 `<namespace>.<method>`）；失败时返回 `{ ok: false, error }`。 */
export declare const invokeHostCore: <T = unknown>(
  method: string,
  params?: unknown,
  signal?: AbortSignal,
) => Promise<HostCoreResult<T>>

/** Rust 宿主核心协议流式订阅的返回流（与 `@ftai/plugin-sdk/remote` 的 `RemoteStream` 形状一致，可直接交给 `ctx.remote.$stream` 自动重连）。 */
export interface HostCoreStream<T = unknown> extends AsyncIterable<T> {
  dispose(): void
}

/** 订阅 Rust 宿主的核心协议流式方法（如 `<namespace>.<method>`）。 */
export declare const streamHostCore: <T = unknown>(
  method: string,
  params?: unknown,
  signal?: AbortSignal,
) => HostCoreStream<T>

// ── 可选托管模型通道扩展 ─────────────────────────────────────────────────────

/** 传给托管模型扩展的最小账号上下文。 */
export interface ManagedModelAccountContext {
  readonly signedIn: boolean
  readonly internal: boolean
}

/** 登录后补充授权门禁可调用的可选企业 SSO 操作（由主应用转发给已注册的内部 SSO 适配器）。 */
export interface ManagedModelPostAuthSso {
  readonly available: boolean
  readonly connected: boolean
  readonly busy: boolean
  load(): void
  connect(): Promise<void>
  cancel(): Promise<void>
}

/** 登录后补充授权门禁页的属性。 */
export interface ManagedModelPostAuthGateProps {
  onContinue(): void
  onSignOut(): void
  sso: ManagedModelPostAuthSso
}

/** 托管模型路由下的一条可用模型摘要。 */
export interface ManagedModelCatalogItem {
  readonly id: string
  readonly name: string
}

/** 设置 → 模型里的托管模型详情页属性。 */
export interface ManagedModelDetailProps {
  onBack(): void
  readonly models: readonly ManagedModelCatalogItem[]
  readonly modelsFailure: { readonly message: string } | null
  refreshManagedModels(manual: boolean): Promise<void>
}

/** 设置 → 模型页里的托管模型入口与详情视图。 */
export interface ManagedModelSettingsSection {
  /** 主详情视图 id，点击列表行「查看」时写入 settingsDetail。 */
  readonly primaryDetailId: string
  /** 匹配此扩展详情页的 settingsDetail id 列表（含向后兼容别名）。 */
  readonly detailIds: readonly string[]
  /** 是否在设置 → 模型列表顶部显示托管服务入口行。 */
  shouldShowRow(account: ManagedModelAccountContext): boolean
  /** 详情页在面包屑里展示的标题（随当前界面语言返回）。 */
  detailTitle(): string
  /** 列表页顶部卡片内的入口行组件。 */
  readonly SummaryRow: ComponentType<{ onOpen(): void }>
  /** 详情页组件。 */
  readonly DetailView: ComponentType<ManagedModelDetailProps>
}

/** 添加远程服务器时的凭据共享文案与能力判断。 */
export interface ManagedModelRemoteShare {
  canShare(account: ManagedModelAccountContext): boolean
  label(): string
  hint(): string
  sharedNotice(): string
  rejectedNotice(): string
}

/**
 * 由托管模型通道接管设置 → 账户页的额度分组与使用记录：`isApplicable` 为真时替换应用自己的额度，应用不再读取它。
 * 两个组件都按登录主体重建，换用户或公司时不必自己清空。
 */
export interface ManagedModelAccountQuota {
  /** 使用记录页的标题，页头与面包屑共用（随当前界面语言返回）。 */
  recordsTitle(): string
  recordsDescription(): string
  /** 账户页里的额度分组，自己画 `SettingsGroup`；`onOpenRecords` 打开使用记录页。 */
  readonly QuotaCard: ComponentType<{ onOpenRecords(): void }>
  /**
   * 使用记录页的内容，只画分组：页头、返回与「刷新」由账户页给出。
   * 点「刷新」时 `revision` 加一，保留当前筛选重新读取。
   */
  readonly RecordsView: ComponentType<{ revision: number }>
}

/** 旧版数据导入报告里的扩展原因分类。 */
export type ManagedModelImportReason =
  | { readonly group: 'existing' | 'hidden' }
  | { readonly group: 'attention' | 'unsupported'; readonly text: string }

/** 旧版数据导入报告的扩展钩子。 */
export interface ManagedModelImportReport {
  classifyReason(kind: string, reason: string): ManagedModelImportReason | null
  itemName(kind: string, key: string): string | null
}

/**
 * 可选托管模型通道扩展：下游发行版可由独立插件在激活时注册、卸载时撤销；
 * 开源默认构建不安装对应插件，所有入口自动隐藏。
 */
export interface ManagedModelExtension {
  /** 此扩展发布的托管模型路由 id（用于模型名展示与不可编辑判断）。 */
  readonly providerId: string
  /** 订阅扩展自身状态变化（如授权状态到达或变更）；返回取消订阅函数。 */
  subscribe(listener: () => void): () => void
  /** 当前账号主体是否适用此托管模型通道。 */
  isApplicable(account: ManagedModelAccountContext): boolean
  /** 扩展的授权状态是否已从宿主完成首次同步（避免启动瞬间误闪授权页）。 */
  isReady(): boolean
  /** 当前本机是否已完成此托管模型通道的授权。 */
  isAuthorized(): boolean
  /** 账号切换或登出时通知扩展清理本地临时状态并取消进行中的授权。 */
  onAccountChanged?(): void
  /** 登录后补充授权页（当 isApplicable && isReady && !isAuthorized 时由 AccountGate 渲染）。 */
  readonly PostAuthGate?: ComponentType<ManagedModelPostAuthGateProps>
  /** 设置 → 模型页的入口行与状态详情页。 */
  readonly settings?: ManagedModelSettingsSection
  /** 接管账户页的额度与使用记录；不提供时账户页照常显示应用自己的额度。 */
  readonly accountQuota?: ManagedModelAccountQuota
  /** 添加远程 Linux 服务器时的凭据共享开关与结果文案。 */
  readonly remoteShare?: ManagedModelRemoteShare
  /** 旧版数据导入报告的原因归类与条目名称。 */
  readonly importReport?: ManagedModelImportReport
}

/** 注册可选托管模型通道扩展，返回撤销函数（随插件代际释放）。 */
export declare const registerManagedModelExtension: (extension: ManagedModelExtension) => () => void

// ── 本机用户主动选择的订阅模型 ────────────────────────────────────────────────

/** 在插件作用域内挂载本机订阅 remote；用 ctx.inject 等待该命名空间就绪再注册界面。 */
export declare const provideSubscriptionRemote: (ctx: Context, provider: string) => void

export interface SubscriptionErrorRecoveryProps {
  /** 宿主分类、HTTP 状态和服务商错误码；不传请求、凭据或原始响应。 */
  readonly code: string
  readonly status?: number
  readonly providerCode?: string
  /** 打开本订阅的设置详情。 */
  onOpen(): void
  /** 默认错误说明。没有针对性处理时原样显示。 */
  readonly children?: ReactNode
}

/** 本机订阅的展示接口。可用不表示已登录应用账号，也不授予自动调用或远程共享权限。 */
export interface SubscriptionProvider {
  /** 与宿主标为 subscription 的模型路由同名，不是展示名。 */
  readonly provider: string
  /** 首次同步结束（包括失败）；只有已获调用许可且当前可用时 isAvailable 才返回 true。 */
  isReady(): boolean
  isAvailable(): boolean
  subscribe(listener: () => void): () => void
  /** 当前语言的设置详情标题、模型选择器分组名（应说明用的是订阅）。 */
  detailTitle(): string
  pickerLabel(): string
  /** 应用提供 SettingsGroup；插件提供 SettingsRow 和独立的 SettingsPage。 */
  readonly SummaryRow: ComponentType<{ onOpen(): void }>
  readonly DetailView: ComponentType<{ onBack(): void }>
  /** 选中时显示的用量归属说明和管理入口。 */
  readonly Usage: ComponentType
  /** 只接管本机该路由的错误说明和恢复操作；挂载时不得自动发起授权或重试。 */
  readonly ErrorRecovery: ComponentType<SubscriptionErrorRecoveryProps>
}

/** 用 ctx.effect 注册，返回随插件代际释放的撤销函数。 */
export declare const registerSubscriptionProvider: (extension: SubscriptionProvider) => () => void

// ── 可选对话来源提供方扩展 ───────────────────────────────────────────────────

/** 插件提供的单条对话来源：由来源插件统一展示在摘要卡片与「查看全部」面板中。 */
export interface ChatSourceEntry {
  /** 唯一键（建议带提供方前缀，如 `<providerId>:<key>`）。 */
  readonly key: string
  /** 摘要卡片与面板列表中的标题。 */
  readonly label: string
  /** 可选悬停完整说明。 */
  readonly title?: string | undefined
  /** 左侧图标组件。 */
  readonly icon: ComponentType<{ className?: string | undefined }>
  /** 摘要卡片点击时的快捷打开行为；不提供时默认打开来源「查看全部」面板。 */
  onOpen?(): void
  /** 面板中标题是否可直接点击触发 `onOpen`。 */
  readonly titleOpenable?: boolean | undefined
  /** 「查看全部」面板中标题下方的自定义详情内容。 */
  renderDetails?(): ReactNode
}

/** 来源提供方提取和打开来源时可用的上下文能力。 */
export interface ChatSourceContext {
  readonly sessionId: string
  readonly locale: string
  openFeatureTab(featureId: string, surface: 'side', data: Record<string, unknown>): boolean
  showNotice(kind: 'success' | 'error', message: string): void
}

/** 对话来源提供方：从会话活动提取该插件相关的来源条目。 */
export interface ChatSourceProvider {
  /** 唯一标识，同时用作埋点 `kind`。 */
  readonly id: string
  /** 排序权重（内置顺序：文件 10、链接 20、数据源 30、扩展默认 40、MCP 工具 50、网页搜索 60）。 */
  readonly order?: number | undefined
  /** 为 true 时仅对内部用户展示（旧会话残留记录也不向非内部用户显示）。 */
  readonly internalOnly?: boolean | undefined
  /** 从会话活动（按时间顺序传入，提供方可倒序遍历以新用在前）提取来源条目。 */
  extract(activity: readonly SessionActivity[], context: ChatSourceContext): readonly ChatSourceEntry[]
}

/** 注册对话来源提供方，返回撤销函数（随插件代际释放）。 */
export declare const registerChatSourceProvider: (provider: ChatSourceProvider) => () => void

/** 订阅当前已注册的对话来源提供方列表。 */
export declare const useChatSourceProviders: () => readonly ChatSourceProvider[]

// ── 能提供消息来源的功能 ─────────────────────────────────────────────────────

/** 功能开启后会经 `ctx.messageFeeds` 注册的来源。功能关着时宿主一半不加载，由常驻的界面一半登记，好让用户知道有它。 */
export interface MessageFeedOffer {
  /** 来源的 id，与 `MessageFeed.id` 一致：来源注册上之后以注册的为准。 */
  readonly id: string
  /** 提供它的功能的 id，用来打开功能页。 */
  readonly feature: string
  readonly name: { readonly 'zh-CN': string; readonly 'en-US': string }
  /** 来源卡片上的图标，一般就是功能的图标；不给时用通用的插件图标。 */
  readonly icon?: ComponentType<{ className?: string | undefined }> | undefined
  /** 为 true 时始终列在来源里；否则用户从「添加来源」里选了才列。 */
  readonly pinned?: boolean | undefined
}

/** 登记能提供的来源，返回撤销函数（随插件代际释放）。 */
export declare const registerMessageFeedOffer: (offer: MessageFeedOffer) => () => void

/** 订阅当前登记的、能提供的来源。 */
export declare const useMessageFeedOffers: () => readonly MessageFeedOffer[]

// ── 可选每轮回复下方产物卡扩展 ───────────────────────────────────────────────

/** 助手单轮回复内发生的一次工具调用摘要（用于推导该轮专属产物卡）。 */
export interface ChatTurnToolCall {
  readonly tool: string
  readonly status: 'inProgress' | 'completed' | 'failed'
  readonly arguments?: unknown
  readonly output?: string
}

/** 每轮回复下方产物卡提供方：按本轮工具调用渲染插件专属卡片；无内容时返回 null，不占位。 */
export interface ChatTurnCardProvider {
  readonly id: string
  readonly component: ComponentType<{
    readonly sessionId: string
    readonly tools: readonly ChatTurnToolCall[]
  }>
}

/** 注册每轮回复下方产物卡提供方，返回撤销函数（随插件代际释放）。 */
export declare const registerChatTurnCardProvider: (provider: ChatTurnCardProvider) => () => void

// ── 可选审批卡扩展（一方插件自定义工具审批卡的标题、说明、选项与回传）────────────

/** 审批卡上的单个选项；主按钮与下拉菜单均由此推导。 */
export interface ApprovalCardChoice {
  readonly id: string
  /** 传给核心审批协议的结论；`accept` 归入右侧同意组，`decline` 归入左侧拒绝组。 */
  readonly decision: 'accept' | 'decline'
  readonly label: string
  /** 同组内的主按钮选项（默认展示在主按钮，同意组同时绑定 Enter 快捷键）；未标记时取同组第一项。 */
  readonly recommended?: boolean
}

/** 审批卡扩展收到的待审批请求上下文（只读，来自宿主 `interactions.watch`）。 */
export interface ApprovalCardContext {
  readonly id: string
  readonly sessionId: string
  readonly toolName: string
  readonly callId?: string
  /** 工具调用参数原文（JSON 字符串）。 */
  readonly arguments?: string
  readonly reason?: string
}

/** 审批卡上展示的一行元信息。 */
export interface ApprovalCardMetaItem {
  readonly text: string
  readonly selectable?: boolean
  readonly clamp?: boolean
}

/** 插件为某次本机工具审批提供的展示与交互描述。 */
export interface ApprovalCardPresentation {
  readonly title: string
  /** 可选的多行元信息（如请求地址、权限说明）。 */
  readonly meta?: readonly ApprovalCardMetaItem[]
  /** 可选的详情代码块（等宽展示）。 */
  readonly detail?: string
  /** 分组动作按钮（按 decision 分为同意组与拒绝组；每组超过一项时自动渲染分体下拉按钮）。 */
  readonly choices: readonly ApprovalCardChoice[]
}

/** 一方插件注册的自定义审批卡提供方：按工具名或参数接管指定本机审批请求的展示与选择回传。 */
export interface ApprovalCardProvider {
  readonly id: string
  /** 判断是否接管这次本机审批请求（远程设备上的审批不交由本机插件扩展处理）。 */
  match(context: ApprovalCardContext): boolean
  /** 按当前界面语言生成卡片标题、元信息与选项。 */
  present(context: ApprovalCardContext, locale: string): ApprovalCardPresentation
  /** 用户点选某个选项后、在向核心发送 `approval.respond` 之前调用（用于先向宿主插件落盘授权或拒绝范围）。 */
  beforeRespond?(context: ApprovalCardContext, choiceId: string): Promise<void>
}

/** 注册自定义审批卡提供方，返回撤销函数（随插件代际释放）。 */
export declare const registerApprovalCardProvider: (provider: ApprovalCardProvider) => () => void

// ── 文档产物导出（Electron 主进程能力）──────────────────────────────────────

export interface ArtifactPdfExportOptions {
  readonly artifactId: string
  readonly title: string
  readonly type?: 'slides' | 'document'
  readonly aspect?: '16:9' | '4:3'
  readonly paper?: 'a4' | 'letter'
}

export interface ArtifactHtmlSaveOptions {
  readonly title: string
  readonly html: string
}

export interface ArtifactFileSaveOptions {
  readonly title: string
  readonly extension: 'html' | 'md' | 'docx'
  readonly filterName: string
  readonly encoding: 'utf8' | 'base64'
  readonly content: string
}

export interface ArtifactExportOutcome {
  readonly canceled: boolean
  readonly filePath?: string
}

/** 弹出保存对话框并由主进程无头 Chromium 打印文档产物为 PDF。 */
export declare const exportArtifactPdf: (options: ArtifactPdfExportOptions) => Promise<ArtifactExportOutcome>

/** 弹出保存对话框并将单文件离线 HTML 原子写入用户选定位置。 */
export declare const saveArtifactHtml: (options: ArtifactHtmlSaveOptions) => Promise<ArtifactExportOutcome>

/** 弹出保存对话框并将导出文件（HTML / Markdown / DOCX）原子写入用户选定位置。 */
export declare const saveArtifactFile: (options: ArtifactFileSaveOptions) => Promise<ArtifactExportOutcome>
