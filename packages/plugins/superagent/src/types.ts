/** 宿主一半与界面一半之间的边界类型：只用 JSON。 */
import type { Platform } from './sources/hosting.ts'
export type { Platform }

/** 只观察：判断结果记成建议，用户同意了才开工；自动：命中就开工。 */
export type Mode = 'observe' | 'auto'
/** 应用界面的语言（界面一半告诉宿主一半）；给用户看的模型输出按它写。 */
export type UiLocale = 'zh-CN' | 'en-US'
export const UI_LOCALES: readonly UiLocale[] = ['zh-CN', 'en-US']

/** 新对话之外单独指定的模型；不指定时跟随新对话的默认模型。 */
export interface ModelChoice {
  provider: string
  model: string
}

/** 勾选的仓库：工作区的路径。 */
export interface RepoChoice {
  path: string
}

export interface Settings {
  mode: Mode
  repos: RepoChoice[]
  /** 来源的开关：来源 id → 开着。没有这一项时一律关着（见 `isFeedOn`）；一个都没开时主动助理不干活（`isRunning`）；注册的来源撤销后这一项留着。
   * 有这一项就是添加了这个来源，各项的先后就是添加的先后：改开关要原地改，移除才删掉。 */
  feeds: Record<string, boolean>
  /** 来源声明的选项选了什么：来源 id → 选项 key → 勾中的 id。注册的来源撤销后照样留着。 */
  feedOptions: Record<string, Record<string, string[]>>
  evalModel: ModelChoice | null
  execModel: ModelChoice | null
}

/** 设置页能勾选的仓库：已登记的工作区，带按 remote 认出的托管地址与项目路径（认不出时为 null）。 */
export interface RepoCandidate {
  path: string
  title: string
  host: string | null
  project: string | null
  /** 托管平台：认不出的是 `unsupported`；没有远程、连不上或还没识别时为 null，识别到后看 {@link SetupView.platforms}。 */
  platform: Platform | 'unsupported' | null
}

/** 设置页能选的模型。 */
export interface ModelOption {
  provider: string
  providerName: string
  model: string
  name: string
}

/** 勾选仓库用到的一个托管地址：平台（认不出时为 null），校验过的账号与令牌的来处（自己存的或本机命令行工具的），或问题（`no-token`、`unauthorized`、`unsupported`、`unreachable`）。 */
export interface GitHostView {
  host: string
  platform: Platform | null
  account: string | null
  source: 'token' | 'cli' | null
  /** 用自己存的令牌连着时，本机 gh / glab 有没有这个地址的登录（只看取不取得到令牌，不校验）：有的话删掉令牌就改回它。其余情况为 false。 */
  cliLogin: boolean
  error: 'no-token' | 'unauthorized' | 'unsupported' | 'unreachable' | null
}

export interface SettingsView {
  settings: Settings
  repos: RepoCandidate[]
  models: ModelOption[]
}

/** 用户没选时评估、执行实际用的模型（开发者给的默认）；取不到时为 null。 */
export interface DefaultModels { assess: ModelOption | null; execute: ModelOption | null }

/** 事件的来源：消息来源的 id，内置的是 `git`、`inbox`，其余是注册的来源。 */
export type SourceKind = string

/**
 * 事件（Trigger）的状态：`pending` 等评估；`evaluating` 在主会话里；`ignored` 评估为忽略（含模型看过却连续 3 批没给去向的）；`routed` 开了工单或转给了工单；
 * `held` 应用关着时发生的，等用户在首页选「回看」或「跳过」；`discarded` 没评估就作废（来源关掉了、用户跳过了，或连续失败超过 24 小时），
 * 不算进「已读取」。
 */
export type TriggerStatus = 'pending' | 'evaluating' | 'ignored' | 'routed' | 'held' | 'discarded'

/** 一条消息来源的事件：一条 GitLab To-Do、一条 Issue / MR 的新评论、收件箱的一行，或注册的来源给的一条。 */
export interface Trigger {
  /** `<来源 id>:…`，如 `git:<地址>:todo:<id>`、`git:<地址>:note:<id>`、`inbox:<id>`。 */
  id: string
  source: SourceKind
  /** 线程：`<来源 id>:…`，如 `git:<地址>:<项目路径>#<iid>`（Issue）、`!<iid>`（MR）。 */
  thread: string
  /** 事件发生的时间（毫秒）。 */
  at: number
  author: string
  /** 会话名，或 Issue / MR 的标题。 */
  title: string
  text: string
  url: string | null
  /** 来源自己的分类，如 GitLab To-Do 的 `action_name` 或 `note`。 */
  kind: string
  /** `high`（GitLab To-Do、来源标的高优先级）的线程先评估；`low` 排在后面。 */
  priority: 'high' | 'low'
  /** 来源的 `threadIsTask`：同一线程的后续事件直接转给在处理它的工单（GitLab）。 */
  threadIsTask: boolean
  /** 线程已结束（Issue 关闭、MR 合并）。 */
  ends?: boolean
  status: TriggerStatus
  /** 归它的工单：一条消息可以开（或转给）几个工单。读它用 `ticketsOf`：旧记录只有 `ticketId`。 */
  ticketIds: string[]
  /** 旧版本的记录：只有一个工单。 */
  ticketId?: string | null
  /** 退回过它的工单：不再转给它们。 */
  rejectedBy: string[]
  /** 最近一次退回的理由，重新评估时给模型看。旧记录没有。 */
  handedBack?: string
  /** 模型正常答完却没给它去向的次数。 */
  misses?: number
  /** 评估没跑成（断网、报错、超时）的次数、第一次的时间与下次最早什么时候再试。 */
  failures?: number
  failedAt?: number
  retryAt?: number
}

/**
 * 工单状态。分组：建议 = `suggested`；进行中 = `queued`、`running`；待我处理 = `waiting`（要我回答）、`ready`、`blocked`（卡住了：
 * 受阻、出错）；已结束 = `done`（执行模型核实目标已达成，不论谁做的）、`dropped`（无需处理：核实目标已不需要或用户说不做了；助理自己结束的建议不留工单，见 `retire`）、`dismissed`（已终止：
 * 忽略建议或页面上终止）。已结束的都归档，用户可以在页面上恢复（`Executor.restore`）。
 * 分组表宿主一半在 `routing.ts`（`ENDED`），界面一半在 `client/react/runtime.ts`（`GROUP`）。
 * 旧版本的 `failed`、`stopped` 在启动时改成 `blocked`（`Executor.resumeAll`）。
 */
export type TicketStatus = 'suggested' | 'queued' | 'running' | 'waiting' | 'ready' | 'blocked' | 'done' | 'dropped' | 'dismissed'

/** 工单的执行先后，从先到后。 */
export const TICKET_PRIORITIES = ['high', 'normal', 'low'] as const
export type TicketPriority = typeof TICKET_PRIORITIES[number]

/** 工单会话交回的状态（`superagent_report`）。结论、草稿、问题由执行模型写在会话的回复里，插件只按它改工单状态。 */
export type ReportState = 'ready' | 'question' | 'blocked' | 'dropped' | 'done'

export interface Ticket {
  /** 用户删掉了它的会话：页面不再列出，worktree 收尾后删掉记录（没收成的下次启动再试）。 */
  deleted?: boolean
  /** 会话已建、工单说明还没发，区别于旧版有会话的继续操作。 */
  awaitingBrief?: boolean
  /** 上一轮没交回状态就结束了（应用退出、被停止，或模型没报就停了）：页面给「继续」。交回状态或用户再发消息时清掉。 */
  interrupted?: boolean
  /** 因应用退出中断后已自动续过一次：再中断就不自动续，交给用户。交回状态时清掉。 */
  autoResumed?: boolean
  /** 模型交回状态时给的回复选项（推荐的在前）：页面画在回复下面，点了确认就当用户发了这一条。会话再跑起来时清掉。 */
  options?: string[] | null
  id: string
  title: string
  status: TicketStatus
  createdAt: number
  updatedAt: number
  endedAt: number | null
  triggerIds: string[]
  threads: string[]
  /**
   * 评估写的开场白：助理口吻的一两句，谁、在哪、什么事与打算。工单详情开头的卡片就是它；后续消息挂到建议上时评估重写它。
   * 旧记录里是一句打算。
   */
  judgment: string
  /** 评估写的「我会这样做」，1–3 条；建议的详情列在开场白卡片下面。旧记录没有。 */
  steps?: string[]
  /** 执行模型最近一次交回状态时写的「处理结果」，2–4 条；等用户处理时显示在输入框上方，结束时存进结束记录。没给时为 null。 */
  done?: string[] | null
  /** 首页日志的一行：最近一次交回 `ready`、`done` 的时间与短句（没写时为 null，显示标题）。之后状态再变也留着。旧记录没有。 */
  log?: { at: number; text: string | null }
  /** 评估给的执行先后：排队的先看它，同级按先来后到；不打断在做的，页面不显示。没给的与旧记录按 `normal`。与事件的 `priority`（先评估哪条）无关。 */
  priority?: TicketPriority
  /** 评估选的仓库（勾选仓库的路径）；不涉及代码时为 null。 */
  repo: string | null
  sessionId: string | null
  /** 工单的 worktree。`base` 是起点（默认分支，或执行时模型换的），`head` 是起点那一刻的提交，用来判断开工了没有；旧记录没有这两项。 */
  worktree: { path: string; branch: string; base?: string; head?: string } | null
  /** 上次按用户的要求推送或写托管平台的时间：读到本人的评论时据此认出是助理代发的。 */
  publishedAt?: number
  /** 结束后又被用户恢复过：之后当普通对话，只由用户的话推动，不再转来新消息、不自己回头推进，在用户的项目目录里干活。 */
  restored?: boolean
  /** 用户看过提示、确认结束时连没应用的改动一起删。恢复时清掉。 */
  discard?: boolean
  /** 最近一次交回状态的时间（含插件自己记的失败、受阻）：列表按它排序。 */
  reportedAt: number | null
  /** 转来、还没交给会话的后续事件。 */
  inbox: string[]
  /** 主动助理自己回头推进过几次（`Executor.revisit`）：时间，与有没有跟用户说。只给下次判断要不要再提。旧记录没有。 */
  revisits?: { at: number; spoke: boolean }[]
}

/**
 * 结束记录：工单按已结束保留期删除、或助理自己结束一条建议时另存的一行，只给评估与开工说明当前情（最近结束的相关工单），页面不显示、不能恢复。
 * 不存对话与消息原文。
 */
export interface EndedRecord {
  id: string
  title: string
  repo: string | null
  threads: string[]
  /** 起因（第一条事件）的来源；没有时为 null。 */
  source: SourceKind | null
  status: Extract<TicketStatus, 'done' | 'dropped' | 'dismissed'>
  endedAt: number
  done: string[] | null
}

/** 页面上的一个工单：带上起因（第一条事件）里卡片要显示的几项。 */
export interface TicketView extends Ticket {
  /**
   * 起因：工单第一条事件。`git` 只在 Issue、MR、PR 的事件上有：`ref` 是 `项目#编号` 或 `项目!编号`（GitLab 的 MR），卡片上作链接文字，
   * 点了在内置浏览器打开 `url`；`target` 是哪一种，`kind` 是评论、待办（GitLab）还是通知（GitHub）。
   */
  origin: (Pick<Trigger, 'source' | 'author' | 'title' | 'at' | 'url' | 'kind' | 'text'> & { git: { ref: string; target: 'issue' | 'mr' | 'pr'; kind: 'comment' | 'todo' | 'notification' } | null }) | null
}

/** 用户在页面上对工单的操作：执行、忽略建议，右键的结束（有没应用的改动时先被拒绝，用户确认后用 `discard` 连改动一起删），已结束的恢复，与中断后的继续。工单的完成由执行模型在会话里报 `done`。 */
export type TicketAction = 'accept' | 'dismiss' | 'terminate' | 'discard' | 'restore' | 'resume'

/** 对话里替一个自定义来源要令牌：弹框的句子都是固定文案，模型只给几个短字段：令牌在那个服务里叫什么（`label`）、
 * 获取页面（没给时为 null）；`rejected` 是上一次填的被服务拒绝了。不含令牌本身。 */
export interface TokenRequest {
  id: string
  sessionId: string
  name: string
  label: string
  url: string | null
  rejected: boolean
}

/** 页面的状态：经 `watch` 推送。已结束的只带最近 50 个。 */
export interface Snapshot {
  tickets: TicketView[]
  /** 等用户填的来源令牌，在发起的对话里弹框；没有时不带。 */
  tokenRequests?: TokenRequest[]
  setup: SetupView
}

/**
 * 配置状态：页面左栏顶部的状态行与默认页的配置卡片按它画，不论在哪里改的配置都当场跟上。
 */
export interface SetupView {
  /** 勾选的仓库，按目录名显示。 */
  repos: string[]
  /** 勾选仓库用到的地址与连接状态；第一次检查还没出结果的不在里面。 */
  hosts: readonly GitHostView[]
  /** 识别过的自建地址是什么平台。 */
  platforms: Record<string, Platform | 'unsupported'>
  /** 还没认完一遍项目里的仓库：这时一个都没勾，不代表用户没选。 */
  reposPending: boolean
  /** 来源与开关：内置的、收件箱的子来源、此刻注册着的，与注册过、现在不在的（`available` 为否，提示先打开提供它的插件）。 */
  feeds: FeedView[]
  /** 存着的整份设置，给开着的设置表单跟上别处的改动（后台勾上的仓库、对话里改的来源与选项）：表单整份保存，不跟上会用旧值盖掉。 */
  settings: Settings
  mode: Mode
  /** 在干活：至少开着一个来源（`isRunning`）。 */
  running: boolean
  /** 今天（本机时区）评估过的消息条数、其中最近一条的时间与新开的工单数，给首页的日志。 */
  today: { read: number; lastAt: number | null; picked: number }
  /** 眼下没有要处理的：开着的来源都读过一轮（至少一个读得到），没有消息在等判断，没有没结束的工单，也没在问回看。 */
  idle: boolean
  /** 要不要问用户回看：`day` 是最近 24 小时（第一次使用，或关了 24 小时以上），`closed` 是应用关闭期间；null 不问。点了任一按钮后不再问。 */
  lookback: 'day' | 'closed' | null
}

/** 设置页的文案：中英两份（同 SDK 的 `LocalizedText`）。 */
export interface Localized {
  'zh-CN': string
  'en-US': string
}

/** 来源声明的一个选项（先只有多选）；候选由 `feedChoices` 现取。 */
export interface FeedOptionView {
  key: string
  title: Localized
  description: Localized | null
  /** 勾了几项（默认页的配置卡片显示）。 */
  chosen: number
}

/** 多选项的一个候选。 */
export interface FeedChoice {
  id: string
  label: string
}

/** 来源的问题：连续几轮读取失败；自定义来源的命令或脚本改过，等用户确认后才继续读（`changed`）。 */
export type FeedError = 'failing' | 'changed'

/** 收件箱子来源的说明、文件夹与取消息的命令（没有时为 null）。页面只显示说明，其余给模型看。 */
export interface InboxSourceView {
  description: string | null
  folder: string
  command: string | null
  intervalMinutes: number
}

/** 一个来源：Git 与收件箱根目录（`builtin` 且 id 为 `git`、`inbox`）的名字由界面按 id 翻译，其余显示 `name`。 */
export interface FeedView {
  id: string
  name: string | Localized
  builtin: boolean
  enabled: boolean
  /** 用户打开它的时间；没记过的没有。 */
  enabledAt?: number
  /** 来源此刻在（注册着）；不在时设置页提示先打开 `provider`。 */
  available: boolean
  /** 提供它的插件的名字；没给时为 null。 */
  provider: Localized | null
  options: FeedOptionView[]
  /** 开着时的问题；关着的不提示。 */
  error: FeedError | null
  /** 收件箱的子来源才有。 */
  inbox: InboxSourceView | null
}

declare module '@ftai/plugin-sdk/host'
 {
  interface RemoteErrorDetailsMap {
    'superagent/invalid-settings': { field: string }
    /** 令牌校验失败，`reason` 同 {@link GitHostView} 的 `error`。 */
    'superagent/git-token': { reason: 'unauthorized' | 'unsupported' | 'unreachable' }
    /** 来源或它的选项不在，或候选取不到。 */
    'superagent/feed-choices': { feed: string; key: string }
    /** 收件箱子来源不在，或文件删不掉。 */
    'superagent/source-remove': { id: string }
    /** 收件箱子来源不在，无法确认。 */
    'superagent/source-approve': { id: string }
    /** 填的令牌不合规（空、过长或带换行）。 */
    'superagent/source-token': { reason: 'invalid' }
    /** 工单此刻不能做这个操作（状态变了）；`reason: 'paused'` 是来源全关着。 */
    'superagent/action-failed': { action: string; reason?: 'paused' | 'unapplied' }
  }
}
