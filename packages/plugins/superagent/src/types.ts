/** 宿主一半与界面一半之间的边界类型：只用 JSON。 */
import type { UserContent } from '@ftai/plugin-sdk/host'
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
  /** 评估给出的去向理由（一句话）：用户追问「那条为什么没提醒我」时据此回答。旧记录没有。 */
  reason?: string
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
 * 工单状态。工单就是一段对话，没有「完成」「结束」这种回不来的状态，用户回复就接着做。含义只有五种：还没同意的提议 = `suggested`；排队 = `queued`；
 * 处理中 = `running`；停下、等用户 = `waiting`（有问题）、`ready`（有结果）、`blocked`（卡住）；停下、不用用户管（页面收进「已处理」）= `done`（目标已达成）、
 * `dropped`（不需要做）、`dismissed`（用户说不用管了：不再跟进，同一件事的新消息也忽略）。
 * 存的值沿用已发布版本认识的这几个，装回旧版也能显示。旧版本的 `failed`、`stopped` 在启动时改成 `blocked`（`Executor.resumeAll`）。
 */
export type TicketStatus = 'suggested' | 'queued' | 'running' | 'waiting' | 'ready' | 'blocked' | 'done' | 'dropped' | 'dismissed'

/** 工单的执行先后，从先到后。 */
export const TICKET_PRIORITIES = ['high', 'normal', 'low'] as const
export type TicketPriority = typeof TICKET_PRIORITIES[number]

/** 工单会话交回的状态（`superagent_report`）。结论、草稿、问题由执行模型写在会话的回复里，插件只按它改工单状态。 */
export type ReportState = 'ready' | 'question' | 'blocked' | 'dropped' | 'done'

export interface Ticket {
  /** 已从页面拿掉、正在删：worktree 与会话删完后删掉记录（没删成的下次启动再试）。 */
  deleted?: boolean
  /** 正在删，但删之前没提示过用户：没合并的分支留着，还在的会话只归档。 */
  keepCode?: boolean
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
  /** 收进「已处理」的时间；没收起时为 null。 */
  endedAt: number | null
  /** 最后一次互动：用户回复、同一件事有新消息、助理有了实际进展。助理回头看了却没有变化不算。列表按它排日期，清理与归档按它算。旧记录没有，读它用 `lastActive`。 */
  activeAt?: number
  triggerIds: string[]
  threads: string[]
  /**
   * 评估写的开场白：助理口吻的一两句，谁、在哪、什么事与打算。工单详情开头的卡片就是它；后续消息挂到提议上时评估重写它。
   * 旧记录里是一句打算。
   */
  judgment: string
  /** 评估写的「我会这样做」，1–3 条；提议的详情列在开场白卡片下面。旧记录没有。 */
  steps?: string[]
  /** 执行模型最近一次交回状态时写的「处理结果」，2–4 条；等用户处理时显示在输入框上方。没给时为 null。没开工就收起的提议里是收起的原因。 */
  done?: string[] | null
  /** 停下时的一句现状（12 个字以内），列表的副标题：结论、问题或卡在哪。没有时为 null，界面按状态写。 */
  subtitle?: string | null
  /** 事项有推进时追加一条，只答疑的回合不记；从旧到新，最多 {@link PROGRESS_MAX} 条。 */
  progress?: { at: number; text: string }[]
  /** 主对话还没告诉用户的进展；`at` 是哪一次，说的时候又变了就再说一次最新的。 */
  news?: { at: number } | null
  /** 上次让用户知道是什么时候（在主对话里说过，或用户当时正开着它）：没提过就查明不用处理的，不说。 */
  toldAt?: number
  /** 旧版本的首页日志：升级时把短句转成 `subtitle`。 */
  log?: { at: number; text: string | null }
  /** 评估给的执行先后：排队的先看它，同级按先来后到；不打断在做的，页面不显示。没给的与旧记录按 `normal`。与事件的 `priority`（先评估哪条）无关。 */
  priority?: TicketPriority
  /** 评估选的仓库（勾选仓库的路径）；不涉及代码时为 null。 */
  repo: string | null
  sessionId: string | null
  /** 工单的 worktree。目录过几天没有互动就拆掉，这里照留着，再做时在原来的路径上重建。`base` 是起点（默认分支，或执行时模型换的），`head` 是起点那一刻的提交，用来判断开工了没有；旧记录没有这两项。 */
  worktree: { path: string; branch: string; base?: string; head?: string } | null
  /** 上次按用户的要求推送或写托管平台的时间：读到本人的评论时据此认出是助理代发的。 */
  publishedAt?: number
  /** 最近一次交回状态的时间（含插件自己记的失败、受阻）。 */
  reportedAt: number | null
  /** 转来、还没交给会话的后续事件。 */
  inbox: string[]
  /** 用户在对话里交代的：没有来源，不受「只观察」与来源全关影响，直接开工，排在最前面。 */
  byUser?: boolean
  /** 用户在主对话里为它说的话与附件，还没交给它的会话的；开工时随第一条消息送达，送到后清掉。推给页面的状态里不带。 */
  request?: UserContent[]
  /** 主动助理自己回头推进过几次（`Executor.revisit`）：时间，与有没有跟用户说。只给下次判断要不要再提。旧记录没有。 */
  revisits?: { at: number; spoke: boolean }[]
}

/** 进度最多留几条。 */
export const PROGRESS_MAX = 50

/**
 * 一张工单的结果摘要，给评估与开工说明当前情。工单还在时现取；工单没了的（旧版本到期删掉的、用户删了对话的）另存一行，页面不显示。
 * 不存对话与消息原文。
 */
export interface EndedRecord {
  id: string
  title: string
  repo: string | null
  threads: string[]
  /** 起因（第一条事件）的来源；没有时为 null。 */
  source: SourceKind | null
  status: TicketStatus
  /** 最后一次互动或结束的时间。 */
  endedAt: number
  done: string[] | null
}

/** 页面上的一个工单：带上起因（第一条事件）里卡片要显示的几项。 */
export interface TicketView extends Omit<Ticket, 'request' | 'log' | 'news' | 'toldAt' | 'activeAt'> {
  activeAt: number
  /** 处理中时正在做的一步（执行模型的待办清单里进行中的那条）；没有时为 null。 */
  step: string | null
  /**
   * 起因：工单第一条事件。`git` 只在 Issue、MR、PR 的事件上有：`ref` 是 `项目#编号` 或 `项目!编号`（GitLab 的 MR），卡片上作链接文字，
   * 点了在内置浏览器打开 `url`；`target` 是哪一种，`kind` 是评论、待办（GitLab）还是通知（GitHub）。
   */
  origin: (Pick<Trigger, 'source' | 'author' | 'title' | 'at' | 'url' | 'kind'> & { git: { ref: string; target: 'issue' | 'mr' | 'pr'; kind: 'comment' | 'todo' | 'notification' } | null }) | null
}

/** 用户在页面上对工单的操作：执行、忽略提议，与中断后的继续。没有「结束」：不用管了由用户在对话里说，助理记下。 */
export type TicketAction = 'accept' | 'dismiss' | 'resume'

/** 消息去向给模型看的说法；`not assessed` 是没评估就作废了，原因在 `reason` 里。 */
export const OUTCOMES = ['ignored', 'ticket', 'not assessed yet', 'waiting for the user to choose whether to look back', 'not assessed'] as const
export type MessageOutcome = typeof OUTCOMES[number]

/** 主对话里给用户选项的工具。 */
export const OPTIONS_TOOL = 'superagent_chat_options'
/** 主对话里对工单做操作的工具。 */
export const ACT_TOOL = 'superagent_ticket_act'

/** 助理在对话里替用户对工单做的操作（`superagent_ticket_act`）：开始一条提议、不再跟进、继续中断的，`reply` 是转达用户的话。 */
export const TICKET_ACTS = ['start', 'leave', 'continue', 'reply'] as const
export type TicketAct = typeof TICKET_ACTS[number]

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

/** 当前账户的主对话。 */
export interface ChatView {
  /** 打开着的会话；打开主动助理页时请宿主打开（`openChat`），工具挂好之前为 null。 */
  sessionId: string | null
  /** 用户在里面说过话。 */
  used: boolean
  /** 记忆文件读不出来时是它的路径。 */
  damaged: string | null
  /** 最近一条回复下面给用户选的选项；没有时为 null。 */
  options: string[] | null
  /** 「指令」的全文；文件读不出来时为 null。 */
  memory: string | null
}

/** 页面的状态：经 `watch` 推送。收进「已处理」的只带最近 200 个。 */
/** 一件事项留下的没合并的分支（worktree 已经拆了，对话也归档了），给设置页清理。 */
export interface LeftoverBranch {
  ticketId: string
  /** 事项标题；没记下标题的旧记录用分支名。 */
  title: string
  /** 仓库目录。 */
  repo: string
  /** 最近互动的时间；事项已经不在了时为 null。 */
  activeAt: number | null
}
export interface Snapshot {
  tickets: TicketView[]
  /** 等用户填的来源令牌，在发起的对话里弹框；没有时不带。 */
  tokenRequests?: TokenRequest[]
  setup: SetupView
  chat: ChatView
}
/** 推给界面的一条状态，界面拼回完整的 {@link Snapshot}。带 `removed` 时 `tickets` 只有新增与改动的，不带时是全部。 */
export interface SnapshotUpdate extends Snapshot {
  /** 上一次之后没了的工单。 */
  removed?: string[]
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
  /** 要不要问用户回看：`day` 是最近 24 小时（第一次使用，或关了 24 小时以上），`closed` 是应用关闭期间；null 不问。点了任一按钮后不再问。 */
  lookback: 'day' | 'closed' | null
  /** 选了回看之后：`running` 还在读或评估；`empty` 看完了，没有事项。有事项的由主对话告诉用户，不在这里写；没读全、说不准的也为 null。 */
  review: { kind: 'day' | 'closed'; state: 'running' | 'empty' } | null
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
    /** 主对话打不开（如没登录、模型不可用）。 */
    'superagent/chat-failed': Record<string, never>
    /** 说明过长或写不进去。 */
    'superagent/memory': { reason: 'too-long' | 'failed' }
    /** 主对话的选项已变或没送到。 */
    'superagent/chat-answer': Record<string, never>
    /** 工单此刻不能做这个操作（状态变了）；`reason: 'paused'` 是来源全关着。 */
    'superagent/action-failed': { action: string; reason?: 'paused' }
  }
}
