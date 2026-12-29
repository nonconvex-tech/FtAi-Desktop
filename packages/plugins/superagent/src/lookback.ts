/**
 * 哪些时候的消息要读：来源关着期间的不补；应用关了一段时间的先存着、问用户要不要回看；第一次使用时问要不要读最近 24 小时。
 * 取舍本身在 `Feeds.ingest`，这里只改它依据的 `readFrom` 与 `lookback`。
 */
import { CATCH_UP_MS, feedTimes, isFeedOn, isRunning } from './feed-on.ts'
import { patchState, state, type Lookback, type State, type Store } from './store.ts'
import type { FeedView, SetupView, Settings } from './types.ts'

/** 应用关了多久才问要不要回看，不到的自动接着读（产品约束）。 */
export const CLOSED_ASK_MS = 3600_000
/**
 * 换上新的设置，同时记下各来源打开的时间，以及用户同意运行的指纹：子来源从关到开时记 `prints` 里的，关掉时删掉。
 * 之后命令或脚本改了就与记下的不一致，不再运行，直到用户确认（见 `subSourceFeed`）。
 * 刚打开的来源清掉游标、记下只收此刻之后的消息：所有来源关着期间的都不补。关掉的不再等回看，全关了就不问了。
 */
export const switched = (current: State, settings: Settings, prints: ReadonlyMap<string, string>): Partial<State> => {
  const approvedCommands = { ...current.approvedCommands }
  for (const [id, print] of prints) {
    if (!isFeedOn(settings, id)) delete approvedCommands[id]
    else if (!isFeedOn(current.settings, id)) approvedCommands[id] = print
  }
  const now = Date.now()
  const opened = Object.keys(settings.feeds).filter(id => isFeedOn(settings, id) && !isFeedOn(current.settings, id))
  // 归档来源的时间只到秒：按整秒记，免得打开那一秒里的消息被当成之前的
  const readFrom = { ...current.readFrom, ...Object.fromEntries(opened.map(id => [id, Math.floor(now / 1000) * 1000])) }
  const cursors = Object.fromEntries(Object.entries(current.cursors).filter(([id]) => !opened.includes(id)))
  const feeds = current.lookback?.feeds?.filter(id => isFeedOn(settings, id) && !opened.includes(id))
  const lookback = current.lookback && isRunning({ settings, knownFeeds: current.knownFeeds }) && (feeds?.length || current.lookback.heldBefore !== undefined)
    ? { ...current.lookback, ...feeds ? { feeds } : {} } : null
  return { settings, approvedCommands, readFrom, cursors, lookback, feedsOnAt: feedTimes(current, settings, now) }
}

/**
 * 启动时：开着来源、应用关了 {@link CLOSED_ASK_MS} 以上的，问用户要不要回看关闭期间的消息（列表里有没有没结束的事都问），问之前那段时间的
 * 消息读进来先存着。关得更短的（重启、更新）自动接着读。上一次还没回答的并在一起问。
 */
export async function holdClosed(store: Store, now: number): Promise<void> {
  await patchState(store, current => {
    const { lastPollAt, lookback } = current
    if (!isRunning(current) || lastPollAt === null || now - lastPollAt < CLOSED_ASK_MS) return {}
    return { lastPollAt: now, lookback: { ...lookback, since: Math.min(lookback?.since ?? lastPollAt, lastPollAt), heldBefore: now } }
  })
}

/** 这次回看写成「最近 24 小时」还是「应用关闭期间」。 */
export const lookbackKind = (lookback: Lookback): 'day' | 'closed' =>
  lookback.feeds?.length || (lookback.heldBefore ?? 0) - lookback.since >= CATCH_UP_MS ? 'day' : 'closed'

/** 回看进行到哪了，见 {@link SetupView.review}。不确定看全了的（来源读不到、有消息没评估成）不说没有事项。 */
export function reviewView(store: Store, feeds: readonly FeedView[], used: boolean): SetupView['review'] {
  const { review, settings } = state(store)
  if (!review || (used && !review.used)) return null
  const waiting = review.waiting.filter(id => isFeedOn(settings, id))
  const stuck = waiting.filter(id => feeds.some(feed => feed.id === id && (!feed.available || feed.error)))
  const statuses = new Set([...store.table('triggers').entries()].filter(([, trigger]) => trigger.at >= review.since && trigger.at <= review.until).map(([, trigger]) => trigger.status))
  if (waiting.length > stuck.length || statuses.has('pending') || statuses.has('evaluating')) return { kind: review.kind, state: 'running' }
  return stuck.length || statuses.has('routed') || statuses.has('discarded') ? null : { kind: review.kind, state: 'empty' }
}

/** 用户回答了回看：存着的消息交给评估或作废，返回要从 `at` 读起的来源。跳过的那段之后再读到也不收。没在问时（用户收起回看的结果）只清掉 `review`。 */
export async function answerLookback(store: Store, go: boolean, now: number, used = false): Promise<{ ids: string[]; at: number }> {
  const at = now - CATCH_UP_MS
  let ids: string[] = []
  await patchState(store, current => {
    const { lookback, settings, readFrom } = current
    const before = go ? undefined : lookback?.heldBefore
    if (go) ids = (lookback?.feeds ?? []).filter(id => isFeedOn(settings, id))
    const skipped = before === undefined ? {} : Object.fromEntries(Object.keys(settings.feeds).filter(id => isFeedOn(settings, id)).map(id => [id, Math.max(readFrom[id] ?? 0, before)]))
    // 应用关闭期间的多半已经读进来存着；还没读过一轮的也等它读完，免得早早写没有事项
    const review = go && lookback ? {
      kind: lookbackKind(lookback), since: ids.length ? Math.min(at, lookback.since) : lookback.since, until: lookback.heldBefore ?? now, used,
      waiting: ids.length ? ids : Object.keys(settings.feeds).filter(id => isFeedOn(settings, id)),
    } : null
    return { lookback: null, review, readFrom: { ...readFrom, ...skipped } }
  })
  const triggers = store.table('triggers')
  for (const [id, trigger] of triggers.entries()) {
    if (trigger.status === 'held') await triggers.put(id, { ...trigger, ...go ? { status: 'pending' as const } : { status: 'discarded' as const, reason: 'Not assessed: the user skipped the messages from while the app was closed.' } })
  }
  return { ids, at }
}
