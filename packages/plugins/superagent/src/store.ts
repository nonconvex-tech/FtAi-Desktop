/**
 * 插件的结构化数据（`ctx.storageDomain`）：全局槽存设置、各来源的游标与当天的计数，表存事件与工单。
 * 外部动作（开会话、建 worktree）先写记录再执行，重启后按记录恢复。
 */
import { defineDomain, domainTable, type Domain, type RecordSchema } from '@ftai/plugin-sdk/host'
import { DEFAULT_SETTINGS } from './settings.ts'
import type { Localized, Settings, Ticket, Trigger, UiLocale } from './types.ts'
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
}

// ponytail: 记录只校验是对象，不逐字段校验；字段变了再加版本与迁移
const record = <T>(): RecordSchema<T> => ({
  parse: value => value as T,
  safeParse: value => ({ success: typeof value === 'object' && value !== null }),
})

const INITIAL: State = { settings: DEFAULT_SETTINGS, cursors: {}, knownFeeds: {}, mainSessionId: null, locale: null, platforms: {}, approvedCommands: {} }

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

/** 全局槽的当前值：缺的字段按初始值补上（superagent 没有发过版，不做旧数据迁移）。 */
export function state(store: Store): State {
  const value = store.global.get() as State
  return { ...INITIAL, ...value, settings: { ...DEFAULT_SETTINGS, ...value.settings } }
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
