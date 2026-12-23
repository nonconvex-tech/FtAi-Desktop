/**
 * 插件的结构化数据（`ctx.storageDomain`）：全局槽存设置、各来源的游标与当天的计数，表存事件与工单。
 * 外部动作（开会话、建 worktree）先写记录再执行，重启后按记录恢复。
 */
import { defineDomain, domainTable, type Domain, type RecordSchema } from '@ftai/plugin-sdk/host'
import { DEFAULT_SETTINGS } from './settings.ts'
import type { EndedRecord, Localized, Settings, Ticket, Trigger, UiLocale } from './types.ts'
import type { Platform } from './sources/hosting.ts'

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
  /** 收件箱子来源 id → 用户打开开关时命令加脚本的指纹（`sourceFingerprint`，没有命令记空串）。与这里不一致时不跑，见 `subSourceFeed`。 */
  approvedCommands: Record<string, string>
  /**
   * 给用户看过的仓库（项目里有认得的远程的）：不在这里的新仓库自动勾上，用户取消勾选的不再自动勾回。
   * null 是还没记过：没勾过仓库的（新用户）把现有的全勾上；勾过的（旧数据）只把现有的记下、不改他的选择。
   */
  knownRepos: string[] | null
  /** 总开关开着时最近一次读来源的时间（毫秒）；从没读过为 null。打开总开关时据它判断要不要问回看。 */
  lastPollAt: number | null
  /** 首页要不要问回看最近 24 小时，见 `SetupView.lookback`。 */
  lookbackOffer: boolean
  /**
   * 结束记录（见 {@link EndedRecord}）：工单删除时存下，保留 90 天。量小（每件一行、不含对话），放在全局槽里，不另开表。
   */
  endedRecords: EndedRecord[]
}

// ponytail: 记录只校验是对象，不逐字段校验；字段变了再加版本与迁移
const record = <T>(): RecordSchema<T> => ({
  parse: value => value as T,
  safeParse: value => ({ success: typeof value === 'object' && value !== null }),
})

const INITIAL: State = { settings: DEFAULT_SETTINGS, cursors: {}, knownFeeds: {}, mainSessionId: null, locale: null, platforms: {}, approvedCommands: {}, knownRepos: null, lastPollAt: null, lookbackOffer: false, endedRecords: [] }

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
 * 全局槽的当前值：缺的字段按初始值补上。总开关是后加的：旧数据没有这一项时，打开过任一来源的算开着（他之前就在用），
 * 否则关着。
 */
export function state(store: Store): State {
  const value = store.global.get() as State
  const stored: Partial<Settings> = value.settings ?? {}
  const active = stored.active ?? Object.values(stored.feeds ?? {}).some(on => on === true)
  return { ...INITIAL, ...value, settings: { ...DEFAULT_SETTINGS, ...stored, active } }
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
