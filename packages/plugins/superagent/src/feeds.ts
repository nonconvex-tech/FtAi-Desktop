/**
 * 消息来源的调度：内置的（Git、收件箱）与其他插件经 `ctx.messageFeeds` 注册的都是 `MessageFeed`，走同一条路。
 *
 * - 来源没设过时一律关着（`isFeedOn`），用户看得到的来源一个都没开时（`isRunning`）一个也不读。每 60 秒（`FEED_POLL_MS`）给每个开着的来源（`isFeedOn`）跑一轮 `poll`；同一个来源同时只跑一轮，上一轮没完时跳过。
 *   加入时与用户打开开关时立刻跑一轮；关着的来源不调用。打开时游标清掉、从那一刻读起（`readFrom`），关着期间的消息不补。
 * - 应用关了一段时间再打开、首页在问回看时，关闭期间发生的消息照常读进来，但存成 `held` 等用户决定（见 `Lookback`）。
 * - 游标按来源 id 存在全局槽的 `cursors` 里，原样交回下一轮；先写事件、再推游标，抛错时游标不动。来源撤销后游标留着，再注册时接着读。
 * - 别的插件经 `ctx.messageFeeds.register` 注册到宿主，本插件从宿主的 `ctx.messageFeedRegistry` 收下（{@link collectFeeds}），与内置的同等
 *   对待，只是不能用内置来源的 id。读一轮、取游标与候选都经宿主回到提供它的插件，那边可能在别的进程里。
 *   注册过的记在 `knownFeeds`（含声明的工具）：提供它的插件关掉后设置页照样列出，提示先打开那个插件。
 * - 来源声明的选项（设置页画、值存在 `feedOptions`）每轮随 `poll` 交回；声明的工具进评估会话的白名单，`hint` 进两个会话的提示词，
 *   都只算开着的来源；关着的来源（含注册过、此刻不在的）声明的工具在工单会话里调用时拒绝（{@link Feeds.blockedTools}），
 *   因为这些工具多由别的插件全局注册，来源撤了工具可能还在。注册的来源由别的插件写，字段按不可信处理：形状不对的丢掉，过长的截断。
 * - 事件归成 `Trigger`：id 与线程键加上 `<来源 id>:` 前缀（已带的不重复加），不同来源的不会撞；按 id 去重后写进存储，交给 `onNew`。
 */
import type { Context } from 'cordis'
import type { FeedEvent, FeedOption, FeedPoll, JsonValue, LocalizedText, MessageFeed } from '@ftai/plugin-sdk/host'
import type { MessageFeedEntry, MessageFeedRegistryApi } from '@ftai/plugin-sdk-internal/host'
import { isFeedOn, isRunning, MAX_FEED_OPTIONS } from './settings.ts'
import { CommandNotApproved, INBOX_PREFIX } from './sources/inbox.ts'
import { patchState, state, type Store } from './store.ts'
import type { FeedChoice, FeedError, FeedView, Localized, Settings, Trigger } from './types.ts'

export const FEED_POLL_MS = 60_000
const FEED_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/
/** 内置来源的 id：注册的来源不能用。 */
export const BUILTIN_FEEDS: readonly string[] = ['git', 'inbox']
/** 名字、选项标题最长多少字；选项说明、`hint` 另有上限；一个来源最多声明几个工具；一个选项最多给几个候选（产品约束）。 */
const NAME_MAX = 64
const DESCRIPTION_MAX = 200
export const HINT_MAX = 500
const TOOLS_MAX = 16
export const CHOICES_MAX = 500
/** 注册过的来源最多记多少个（同设置里来源开关的上限）。 */
const KNOWN_MAX = 64
/** 连续失败几轮后设置页提示出错（产品约束）。 */
export const FAILING_ROUNDS = 3

/** 加入时整理过的来源：字段都合规，`poll` 仍是原来的。 */
interface Normalized {
  name: string | Localized
  provider: Localized | null
  options: FeedOption[]
  tools: string[]
  hint: string
}

interface Entry {
  feed: MessageFeed
  info: Normalized
  builtin: boolean
  /** 在跑的这一轮；没在跑时为 null。 */
  running: Promise<void> | null
  abort: AbortController
  /** 连续失败的轮数，成功一轮清零。 */
  failures: number
  /** 设置页显示的问题：连续失败 {@link FAILING_ROUNDS} 轮。 */
  error: FeedError | null
  /** 打开（或回看）之后读成过一轮；关着时清掉。 */
  read: boolean
}

const clip = (text: string, max: number) => text.trim().slice(0, max)
/** 中英两份都是非空字符串才算；否则当没给。 */
function localized(value: unknown, max: number): Localized | null {
  const text = value as Partial<LocalizedText> | null
  const zh = typeof text?.['zh-CN'] === 'string' ? clip(text['zh-CN'], max) : ''
  const en = typeof text?.['en-US'] === 'string' ? clip(text['en-US'], max) : ''
  return zh && en ? { 'zh-CN': zh, 'en-US': en } : null
}

/** 整理注册的来源给的可选字段：不合规的选项、工具名丢掉，名字缺了用 id。 */
function normalize(feed: MessageFeed): Normalized {
  const name = typeof feed.name === 'string' && feed.name.trim() ? clip(feed.name, NAME_MAX) : localized(feed.name, NAME_MAX) ?? feed.id
  const options = (Array.isArray(feed.options) ? feed.options : [])
    .filter(option => typeof option?.key === 'string' && FEED_ID.test(option.key) && option.kind === 'multi-select'
      && typeof option.choices === 'function' && localized(option.title, NAME_MAX) !== null)
    .filter((option, index, all) => all.findIndex(other => other.key === option.key) === index)
    .slice(0, MAX_FEED_OPTIONS)
  const tools = [...new Set((Array.isArray(feed.tools) ? feed.tools : []).filter(tool => typeof tool === 'string' && TOOL_NAME.test(tool)))].slice(0, TOOLS_MAX)
  return {
    name,
    provider: localized(feed.provider, NAME_MAX),
    options,
    tools,
    hint: typeof feed.hint === 'string' ? clip(feed.hint, HINT_MAX) : '',
  }
}

/** 一条事件归成待评估的 Trigger；缺 id 或正文的丢掉。注册的来源由别的插件写，字段按不可信处理。 */
export function toTrigger(feed: Pick<MessageFeed, 'id' | 'threadIsTask'>, event: FeedEvent, now: number): Trigger | null {
  if (typeof event?.id !== 'string' || !event.id || typeof event.text !== 'string') return null
  const scoped = (value: string) => value.startsWith(`${feed.id}:`) ? value : `${feed.id}:${value}`
  const str = (value: unknown) => typeof value === 'string' ? value : ''
  return {
    id: scoped(event.id),
    source: feed.id,
    thread: scoped(typeof event.thread === 'string' && event.thread ? event.thread : event.id),
    at: typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : now,
    author: str(event.author),
    title: str(event.title),
    text: event.text,
    url: typeof event.url === 'string' && /^https?:\/\//i.test(event.url) ? event.url : null,
    kind: str(event.kind),
    priority: event.priority === 'low' ? 'low' : 'high',
    threadIsTask: feed.threadIsTask === true,
    ...event.ends === true ? { ends: true } : {},
    status: 'pending',
    ticketIds: [],
    rejectedBy: [],
  }
}

export class Feeds {
  private readonly entries = new Map<string, Entry>()

  constructor(
    private readonly home: Context,
    private readonly store: Promise<Store>,
    private readonly onNew: (triggers: Trigger[]) => void,
    /** 来源加入、撤销时（设置页的来源列表、评估会话的工具随之变）。 */
    private readonly onChange: () => void = () => {},
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * 加入一个来源，返回撤销函数。id 不合法或已被占用时抛错。
   * @param builtin - 内置的来源（Git、收件箱）：它们的 id 不给注册的来源用，也不记进 `knownFeeds`。
   */
  add(feed: MessageFeed, builtin = false): () => void {
    if (typeof feed?.id !== 'string' || !FEED_ID.test(feed.id)) throw new Error(`invalid feed id: ${String(feed?.id)}`)
    if (typeof feed.poll !== 'function') throw new Error(`feed ${feed.id} has no poll`)
    if (this.entries.has(feed.id)) throw new Error(`feed id already registered: ${feed.id}`)
    const entry: Entry = { feed, info: normalize(feed), builtin, running: null, abort: new AbortController(), failures: 0, error: null, read: false }
    this.entries.set(feed.id, entry)
    if (!builtin) void this.remember(feed.id, entry.info)
    this.onChange()
    void this.poll(feed.id)
    return () => {
      if (this.entries.get(feed.id) !== entry) return
      this.entries.delete(feed.id)
      entry.abort.abort()
      this.onChange()
    }
  }

  /** 记下注册过的来源（名字与提供它的插件），变了才写；记满了不再记新的。 */
  private async remember(id: string, info: Normalized): Promise<void> {
    const store = await this.store
    const known = { name: info.name, provider: info.provider, tools: info.tools }
    await patchState(store, current => {
      const previous = current.knownFeeds[id]
      if (previous ? JSON.stringify(previous) === JSON.stringify(known) : Object.keys(current.knownFeeds).length >= KNOWN_MAX) return {}
      return { knownFeeds: { ...current.knownFeeds, [id]: known } }
    })
    this.onChange()
  }

  /** 开着的来源里能从指定时间读起的（给了 `since`）。 */
  rewindable(settings: Settings): string[] {
    return this.enabled(settings).filter(entry => entry.feed.since).map(entry => entry.feed.id)
  }

  /** 开着的来源是否都读过了：每个都读成过一轮或已经报错，且至少一个读得到。`unreadable` 是读成了也等于没读的（Git 一个仓库都没连上）。 */
  caughtUp(settings: Settings, unreadable: readonly string[]): boolean {
    const entries = this.enabled(settings).filter(entry => entry.feed.id !== 'inbox')
    const readable = entries.filter(entry => !entry.error && !unreadable.includes(entry.feed.id))
    return readable.length > 0 && readable.every(entry => entry.read)
  }

  has(id: string): boolean {
    return this.entries.has(id)
  }

  /** 设置页的来源列表：此刻在的，加上注册过、现在不在的。 */
  list(store: Store): FeedView[] {
    const { settings, knownFeeds } = state(store)
    const present: FeedView[] = [...this.entries.entries()].map(([id, { info, builtin, error }]) => {
      const enabled = isFeedOn(settings, id)
      return {
        id, name: info.name, builtin, enabled, available: true, provider: info.provider,
        error: enabled ? error : null, inbox: null,
        options: info.options.map(option => ({
          key: option.key, title: localized(option.title, NAME_MAX)!, description: localized(option.description, DESCRIPTION_MAX),
          chosen: settings.feedOptions[id]?.[option.key]?.length ?? 0,
        })),
      }
    })
    const absent: FeedView[] = Object.entries(knownFeeds).filter(([id]) => !this.entries.has(id) && !BUILTIN_FEEDS.includes(id))
      .map(([id, known]) => ({
        id, name: known.name, builtin: false, enabled: isFeedOn(settings, id),
        available: false, provider: known.provider, options: [], error: null, inbox: null,
      }))
    return [...present, ...absent]
  }

  /** 开着的来源声明的工具（评估会话的白名单），排序去重。 */
  tools(settings: Settings): string[] {
    return [...new Set(this.enabled(settings).flatMap(entry => entry.info.tools))].sort()
  }

  /**
   * 关着的来源声明的工具：两个会话都按调用时的开关拒绝它们。这些工具多由别的插件全局注册（如聊天类插件的工具），
   * 不拦的话没勾选的来源照样被读。注册过、此刻不在的来源（提供它的插件关了，工具可能还在）按 `knownFeeds` 记下的工具算；
   * 开着的来源也声明了的不算。值是关着的那个来源的名字：拒绝时要说清是哪一个，免得模型以为别的来源也读不了。
   */
  blockedTools(store: Store): Map<string, string> {
    const { settings, knownFeeds } = state(store)
    const open = new Set(this.tools(settings))
    const present = [...this.entries.values()].filter(entry => !isFeedOn(settings, entry.feed.id)).map(entry => ({ name: entry.info.name, tools: entry.info.tools }))
    const absent = Object.entries(knownFeeds).filter(([id]) => !this.entries.has(id) && !isFeedOn(settings, id)).map(([, known]) => ({ name: known.name, tools: known.tools ?? [] }))
    return new Map([...present, ...absent].flatMap(({ name, tools }) => tools.filter(tool => !open.has(tool)).map(tool => [tool, typeof name === 'string' ? name : name['en-US']] as const)))
  }

  /** 开着的来源怎么读上下文（两个会话的提示词）。 */
  hints(settings: Settings): { id: string; hint: string }[] {
    return this.enabled(settings).filter(entry => entry.info.hint).map(entry => ({ id: entry.feed.id, hint: entry.info.hint }))
  }

  private enabled(settings: Settings): Entry[] {
    return [...this.entries.values()].filter(entry => isFeedOn(settings, entry.feed.id))
  }

  /** 一个选项的候选；来源或选项不在时为 null。只留合规的前 500 个。 */
  async choices(id: string, key: string, signal: AbortSignal): Promise<FeedChoice[] | null> {
    const option = this.entries.get(id)?.info.options.find(item => item.key === key)
    if (!option) return null
    const list = await option.choices(signal)
    return (Array.isArray(list) ? list : [])
      .filter(item => typeof item?.id === 'string' && item.id && item.id.length <= 200 && typeof item.label === 'string')
      .slice(0, CHOICES_MAX).map(item => ({ id: item.id, label: clip(item.label, NAME_MAX) }))
  }

  /**
   * 回看：`ids` 里开着、给了 `since` 的来源把游标换成从 `at` 读起，再各跑一轮。没给 `since` 的（收件箱）不动。
   * 先等在跑的一轮跑完，换完游标后的这一轮才会马上起；等的时候定时器又起的一轮发现游标被换过就不写回自己的（见 `round`）。
   */
  async rewind(at: number, ids: readonly string[]): Promise<void> {
    const reread = () => { for (const id of ids) { const entry = this.entries.get(id); if (entry) entry.read = false } }
    reread()
    const store = await this.store
    const cursors: Record<string, unknown> = {}
    for (const [id, entry] of this.entries) {
      if (!ids.includes(id) || !entry.feed.since || !isFeedOn(state(store).settings, id)) continue
      await entry.running
      try { cursors[id] = await entry.feed.since(at) } catch (error) { this.home.logger.warn(`superagent: feed ${id} since failed: ${String(error)}`) }
    }
    if (Object.keys(cursors).length) {
      const from = Object.fromEntries(Object.keys(cursors).map(id => [id, at]))
      await patchState(store, current => ({ cursors: { ...current.cursors, ...cursors }, readFrom: { ...current.readFrom, ...from } }))
    }
    // 等的时候在跑的那一轮读完会记成读过，再清一次
    reread()
    this.tick()
  }

  /** 每个来源跑一轮（定时器调用）。 */
  tick(): void {
    for (const id of this.entries.keys()) void this.poll(id)
  }

  /** 给一个来源跑一轮：上一轮没完时不另起，返回在跑的那一轮。 */
  poll(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) return Promise.resolve()
    entry.running ??= this.round(id, entry).finally(() => { entry.running = null })
    return entry.running
  }

  /** 一轮：读到的事件先写进存储，再推游标。 */
  private async round(id: string, entry: Entry): Promise<void> {
    try {
      const store = await this.store
      const current = state(store), { settings, cursors } = current
      // 一个用户看得到的来源都没开时谁也不读（含设置页不列的收件箱根目录）
      if (!isRunning(current) || !isFeedOn(settings, id)) { entry.read = false; return }
      const previous = cursors[id] ?? null
      // 只交回这个来源声明了的选项：撤掉的选项留在设置里的旧值不给
      const chosen = settings.feedOptions[id] ?? {}
      const options = Object.fromEntries(entry.info.options.map(option => [option.key, chosen[option.key] ?? []]))
      const result = await entry.feed.poll(previous, entry.abort.signal, options)
      // 撤销后迟到的结果不写：来源可能已换了一个同 id 的
      if (this.entries.get(id) !== entry) return
      const now = this.now()
      const events = Array.isArray(result?.events) ? result.events : []
      await this.ingest(store, events.map(event => toTrigger(entry.feed, event, now)).filter((trigger): trigger is Trigger => trigger !== null))
      const cursor = result?.cursor ?? null
      // 只在游标还是这一轮读时的那个才写：这一轮跑着时回看换了游标的，留着回看的，下一轮从那里读
      if (JSON.stringify(cursor) !== JSON.stringify(previous)) {
        await patchState(store, current => JSON.stringify(current.cursors[id] ?? null) === JSON.stringify(previous) ? { cursors: { ...current.cursors, [id]: cursor } } : {})
      }
      if (!entry.read) { entry.read = true; this.onChange() }
      this.settle(entry, null)
    } catch (error) {
      if (entry.abort.signal.aborted) return
      this.home.logger.warn(`superagent: feed ${id} poll failed: ${String(error)}`)
      this.settle(entry, error)
    }
  }

  /** 记下这一轮的结果：失败连续 {@link FAILING_ROUNDS} 轮才提示，内容改过待确认的立刻提示、不算失败；问题变了时通知设置页。 */
  private settle(entry: Entry, error: unknown): void {
    const changed = error instanceof CommandNotApproved
    entry.failures = error === null || changed ? 0 : entry.failures + 1
    const next: FeedError | null = changed ? 'changed' : entry.failures >= FAILING_ROUNDS ? 'failing' : null
    if (next === entry.error) return
    entry.error = next
    this.onChange()
  }

  /**
   * 写进存储里还没有的事件，交给 `onNew`。同一批里的重复（GitLab 两路读到同一条评论）也只算一次。
   * 所有来源在这里按同一条规则取舍：读的时候来源关掉了的、发生在 `readFrom` 之前的不要；在问回看时，应用关闭期间的存成 `held`。
   */
  private async ingest(store: Store, triggers: Trigger[]): Promise<void> {
    const table = store.table('triggers')
    const { settings, readFrom, lookback } = state(store)
    const fresh = [...new Map(triggers.map(trigger => [trigger.id, trigger])).values()]
      .filter(trigger => isFeedOn(settings, trigger.source) && trigger.at >= (readFrom[trigger.source] ?? 0) && table.get(trigger.id) === undefined)
    for (const trigger of fresh) await table.put(trigger.id, trigger.at < (lookback?.heldBefore ?? 0) ? { ...trigger, status: 'held' } : trigger)
    if (fresh.length) this.onNew(fresh)
  }

  dispose(): void {
    for (const entry of this.entries.values()) entry.abort.abort()
    this.entries.clear()
  }
}

/** 宿主交来的登记换成来源：说明照抄（`Feeds.add` 会整理），调用经宿主回到提供它的插件。 */
function remoteFeed({ registration, id, rewindable, info }: MessageFeedEntry, registry: MessageFeedRegistryApi): MessageFeed {
  const { options, ...described } = info as Omit<MessageFeed, 'id' | 'poll' | 'since' | 'options'> & { options: Omit<FeedOption, 'choices'>[] }
  return {
    ...described,
    id,
    options: options.map(option => ({
      ...option,
      choices: signal => registry.choices(registration, option.key, signal) as ReturnType<FeedOption['choices']>,
    })),
    // 来源给的结论形状不保证，`toTrigger` 逐项核对
    poll: async (cursor, signal, chosen) => await registry.poll(registration, cursor as JsonValue, chosen, signal) as unknown as FeedPoll<unknown>,
    ...rewindable ? { since: (at: number) => registry.since(registration, at) } : {},
  }
}

/**
 * 收别的插件注册的来源：开着的时候宿主才提供 `ctx.messageFeeds`，注册方的 `ctx.inject(['messageFeeds'], …)` 随之启停。注册不等于开始读：
 * 用户在设置里打开后才读。
 */
export function collectFeeds(ctx: Context, feeds: Feeds): void {
  const registry = ctx.messageFeedRegistry
  const collected = new Map<number, () => void>()
  ctx.effect(() => () => {
    for (const remove of collected.values()) remove()
    collected.clear()
  }, 'superagent: collected feeds')
  registry.open({ ids: [...BUILTIN_FEEDS], prefixes: [INBOX_PREFIX] }, entries => {
    const present = new Set(entries.map(entry => entry.registration))
    // 先撤后加：同一个 id 撤销后马上重新注册的，这一份里只有新的
    for (const [registration, remove] of collected) {
      if (present.has(registration)) continue
      collected.delete(registration)
      remove()
    }
    for (const entry of entries) {
      if (collected.has(entry.registration)) continue
      try {
        collected.set(entry.registration, feeds.add(remoteFeed(entry, registry)))
      } catch (error) {
        ctx.logger.warn(`superagent: feed ${entry.id} was not added: ${String(error)}`)
      }
    }
  })
}
