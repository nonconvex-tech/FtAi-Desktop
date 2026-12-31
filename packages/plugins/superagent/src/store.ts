/**
 * 插件的结构化数据（`ctx.storageDomain`）：全局槽存设置、各来源的游标与当天的计数，表存事件与工单。
 * 外部动作（开会话、建 worktree）先写记录再执行，重启后按记录恢复。
 */
import { defineDomain, domainTable, type Domain, type RecordSchema } from '@ftai/plugin-sdk/host'
import { DEFAULT_SETTINGS } from './settings.ts'
import { INBOX_PREFIX } from './feed-on.ts'
import type { EndedRecord, Localized, Settings, Ticket, Trigger, UiLocale } from './types.ts'
import type { Platform } from './sources/hosting.ts'

/** 一个账户的主对话。 */
export interface ChatRecord {
  sessionId?: string
  /** 用户在里面说过话：没说过时页面显示空对话的说明。 */
  used?: boolean
  /** 助理主动说过话：同样不再显示空对话的说明。 */
  followedUpAt?: number
  /** 最近一条回复给用户的选项；对话再跑起来时清掉。 */
  options?: string[] | null
}

export interface State {
  settings: Settings
  /** 来源 id → 游标（`MessageFeed.poll` 返回的，原样交回）；从没读过的来源没有这一项。Git 是按地址的毫秒，见各自的来源。 */
  cursors: Record<string, unknown>
  /** 注册过的来源：提供它的插件关掉、来源不在时，设置页凭这里照样列出它，提示先打开那个插件。 */
  knownFeeds: Record<string, { name: string | Localized; provider: Localized | null; tools?: string[] }>
  /** 主会话（评估）的会话 id；重启后续上同一个会话。 */
  mainSessionId: string | null
  /** 应用界面最近一次的语言（界面一半打开时告诉宿主一半）；应用没开过时为 null。应用关着时评估照常跑，按记下的写。 */
  locale: UiLocale | null
  /** 托管地址 → 平台（探测过的；认不出的记 `unsupported`）。连不上的不记，下次再探。 */
  platforms: Record<string, Platform | 'unsupported'>
  /** 收件箱子来源 id → 用户上次同意运行的命令加脚本的指纹（`sourceFingerprint`，没有命令记空串）。与这里不一致时不跑，见 `subSourceFeed`。 */
  approvedCommands: Record<string, string>
  /** 来源 id → 用户打开它的时间（毫秒），首页日志的「开始关注」；关掉时删掉，升级前就开着的没有。 */
  feedsOnAt: Record<string, number>
  /**
   * 给用户看过的仓库（项目里有认得的远程的）：不在这里的新仓库自动勾上，用户取消勾选的不再自动勾回。
   * null 是还没记过：没勾过仓库的（新用户）把现有的全勾上；勾过的（旧数据）只把现有的记下、不改他的选择。
   */
  knownRepos: string[] | null
  /** 来源 id → 只收这一刻之后的消息：打开来源时记下，关着期间的不补；回看、跳过时随之改。升级前就开着的没有，照旧全收。 */
  readFrom: Record<string, number>
  /** 开着来源时最近一次读来源的时间（毫秒）；从没读过为 null（第一次使用）。启动时据它算应用关了多久。 */
  lastPollAt: number | null
  /** 首页在问的回看，见 {@link Lookback}；没在问时为 null。 */
  lookback: Lookback | null
  /** 用户选了回看之后的进展，见 {@link Review}；没回看过或用户看过结果后为 null。 */
  review?: Review | null
  /** 上次回头看等着用户的工单的时间（`revisit.ts`，两次至少隔 4 小时）；从没看过为 null。 */
  revisitedAt: number | null
  /** 账户的槽 → 上次总结成工作习惯的时间（`revisit.ts`，一天最多一次），与那时「指令」的摘要：指令变了要重新对照。 */
  learned?: Record<string, { at: number; instructions: string }>
  /** 从什么时候起是哪个账户，按先后。工单不分账户，据此认出里面的话是谁说的；第一条从 0 算起（记录之前的都归它）。 */
  signIns?: { slot: string; at: number }[]
  /** 上次看用户的新提交有没有解决开着的工单（`revisit.ts`）：时间，与各仓库（含子模块）那时本地分支指向的提交。 */
  commitCheck?: { at: number; tips: Record<string, string[]> }
  /** 用户最近一次在用应用的时间（窗口获得焦点）：上次回头看之后没来过就不再看，免得没人时白耗用量。 */
  presentAt: number | null
  /** 从「结束」改成「一段对话」的那次升级是什么时候（没有旧工单的就是第一次启动）：旧工单的清理期限从这一刻算起。没转换过时没有。 */
  migratedAt?: number
  /** 升级后要在主对话里说一次的说明：「活动」里有几件事在等用户。说过就清掉。 */
  notice?: { waiting: number } | null
  /** 上次看到应用里有哪些项目（路径）：少了的就是用户移除了，据此删掉它的工单。没记过时没有，那一次只记下。 */
  projects?: string[]
  /**
   * 没了的工单留下的一行（见 {@link EndedRecord}），保留 90 天。量小（每件一行、不含对话），放在全局槽里，不另开表。
   */
  endedRecords: EndedRecord[]
  /** worktree 拆掉之后留着的分支（见 {@link KeptBranch}），每天复查。旧数据没有，那时留下的分支不动。 */
  keptBranches?: KeptBranch[]
  /** 账户的槽（`accountSlot`）→ 它的主对话。工单与设置不分账户，主对话与 `user.md` 分。 */
  chats: Record<string, ChatRecord>
}

/** worktree 拆掉之后留下的分支。没有改动或已合并的就删，没合并的一直留着；工单再做起来、重建了 worktree 就去掉这条。旧版本的记录里还有期限，不再看。 */
export interface KeptBranch {
  ticketId: string
  repo: string
  branch: string
  base: string | null
  /** 事项标题，事项删掉之后列给用户看。旧记录没有。 */
  title?: string
}

/** 等用户决定的回看。两种可以同时有：第一次使用的卡片还没点，应用又关了一段时间。 */
export interface Lookback {
  /** 要回看的这一段从什么时候开始，决定卡片写「最近 24 小时」还是「应用关闭期间」。 */
  since: number
  /** 应用关闭后重新打开的时间：这之前发生的消息先存成 `held`，不评估。 */
  heldBefore?: number
  /** 第一次使用时打开的来源：回看时把它们的游标退回 24 小时前。 */
  feeds?: string[]
}

/** 用户选了的回看：页面据此写「正在回看」与看完没有事项的结果（`lookback.ts` 的 `reviewView`）。 */
export interface Review {
  kind: 'day' | 'closed'
  /** 回看的是这一段里发生的消息。 */
  since: number
  until: number
  /** 还没从这一段读过一轮的来源；读成功一轮去掉一个。 */
  waiting: string[]
}

// ponytail: 记录只校验是对象，不逐字段校验；字段变了再加版本与迁移
const record = <T>(): RecordSchema<T> => ({
  parse: value => value as T,
  safeParse: value => ({ success: typeof value === 'object' && value !== null }),
})

const INITIAL: State = { settings: DEFAULT_SETTINGS, cursors: {}, knownFeeds: {}, mainSessionId: null, locale: null, platforms: {}, approvedCommands: {}, feedsOnAt: {}, knownRepos: null, readFrom: {}, lastPollAt: null, lookback: null, revisitedAt: null, presentAt: null, endedRecords: [], chats: {} }

export const DOMAIN = defineDomain({
  name: 'superagent',
  version: 1,
  global: { schema: record<State>(), initial: INITIAL },
  tables: {
    triggers: domainTable<string, Trigger>(record<Trigger>()),
    tickets: domainTable<string, Ticket>(record<Ticket>()),
  },
})

export type Store = Domain<typeof DOMAIN>

/**
 * 全局槽的当前值：缺的字段按初始值补上。
 *
 * 迁移总开关：来源原来是 Git 与注册来源没设过时默认开、由总开关 `active` 管读不读；现在去掉总开关、来源一律默认关。
 * 原来总开关开着（存着 `active: true`）的用户一直在跑：把 Git 与注册过的非收件箱来源里没设过的补成开着，升级后照旧运行。
 * 只在读时补；下一次任何写全局槽（`patchState`，开着来源时每轮读来源都会写）都会把补好的值存下、`active` 随之去掉，之后不再补，
 * 所以只认 `active: true`，不能拿「开着哪个来源」推断，否则新用户以后注册的来源也会被补开。
 * 原来总开关关着（存着 `active: false`）的用户本来没在跑：手动开过的来源也一并写成关着，免得升级后被自动启动；开关项留着，动过开关的才照样列在来源里。
 * 同样只认显式的 `false`：迁移后 `active` 已去掉，缺省不能当成关着，否则用户之后开的来源会被反复清掉。
 */
export function state(store: Store): State {
  const value = store.global.get() as State
  const { active, ...stored } = (value.settings ?? {}) as Partial<Settings> & { active?: boolean }
  const feeds = Object.fromEntries(Object.entries(stored.feeds ?? {}).map(([id, on]) => [id, on && active !== false]))
  if (active === true) {
    for (const id of ['git', ...Object.keys(value.knownFeeds ?? {})]) {
      if (id !== 'inbox' && !id.startsWith(INBOX_PREFIX)) feeds[id] ??= true
    }
  }
  return { ...INITIAL, ...value, settings: { ...DEFAULT_SETTINGS, ...stored, feeds } }
}

const chains = new WeakMap<Store, Promise<unknown>>()

/** 改全局槽，按调用顺序串行：读的是排到它时的值，并发的修改不会互相覆盖。 */
export function patchState(store: Store, patch: Partial<State> | ((current: State) => Partial<State>)): Promise<void> {
  const run = (chains.get(store) ?? Promise.resolve()).then(() => {
    const current = state(store)
    return store.global.set({ ...current, ...(typeof patch === 'function' ? patch(current) : patch) })
  })
  chains.set(store, run.catch(() => {}))
  return run
}
