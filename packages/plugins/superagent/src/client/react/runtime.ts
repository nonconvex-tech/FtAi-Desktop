/**
 * 界面一半的运行时：持有宿主一半的调用端口，以及宿主推来的页面状态。宿主一半还没就绪时 `host` 为 null，
 * 页面与设置据此显示读取中的样子。快照只在变化时换新引用，供 useSyncExternalStore 订阅。
 */
import type { MessageFeedOffer } from '@ftai/plugin-sdk-internal/app'
import type { DefaultModels, FeedChoice, FeedView, GitHostView, Localized, Mode, Settings, SettingsView, SetupView, Snapshot, SourceKind, TicketAction, TicketStatus, TicketView } from '../../types.ts'

export interface HostPort {
  settingsView(): Promise<SettingsView>
  defaultModels(): Promise<DefaultModels>
  saveSettings(settings: Settings): Promise<Settings>
  /** 移除一个收件箱子来源，连同它的文件。 */
  removeSource(id: string): Promise<void>
  /** 确认一个改过的收件箱子来源，按现在的内容继续读。 */
  approveSource(id: string): Promise<void>
  /** 令牌弹框的回答，null 是用户关掉；失败时抛 {@link RemoteFailure}。 */
  answerToken(id: string, token: string | null): Promise<void>
  setMode(mode: Mode): Promise<void>
  /** 失败时抛 {@link RemoteFailure}。 */
  setGitToken(host: string, token: string): Promise<GitHostView>
  clearGitToken(host: string): Promise<GitHostView[]>
  ticketAction(id: string, action: TicketAction): Promise<void>
  /** 回复选项点选并确认：当作用户发了这一条。 */
  ticketAnswer(id: string, index: number): Promise<void>
  /** 首页回看卡片的两个按钮：`go` 时回看，否则跳过。 */
  lookback(go: boolean): Promise<void>
  /** 来源一个选项的候选；失败时抛 {@link RemoteFailure}。 */
  feedChoices(feed: string, key: string): Promise<FeedChoice[]>
  /** 订阅页面状态，返回退订。 */
  watch(update: (snapshot: Snapshot) => void, failed: () => void): () => void
}

/** remote 调用的失败：错误码与宿主给的 details。 */
export class RemoteFailure extends Error {
  constructor(readonly code: string, readonly details: Record<string, unknown> | undefined) {
    super(code)
  }
}

export interface Bindings {
  host: HostPort | null
  /** 宿主推来的最新状态；没开或还没到时为 null。 */
  snapshot: Snapshot | null
  retryWatch: (() => void) | null
  /** 页面左栏选中的工单；主列显示它的会话（建议显示评估写的打算）。只在内存里，重启后不选。 */
  selected: string | null
  /** 列表收起的段；默认只收起「已完成」。只在内存里。 */
  closed: Record<Section, boolean>
  /** 左栏的搜索词；只在内存里。 */
  search: string
}

/** 内置来源：名字按 id 翻译（`filters.<id>`），注册的来源显示自己给的名字。 */
export const BUILTIN_SOURCES: readonly SourceKind[] = ['git', 'inbox']

/** 来源给的文案按界面语言取（只给了一个字符串的名字两种语言都用它）。 */
export const localize = (text: string | Localized, locale: string): string =>
  typeof text === 'string' ? text : locale === 'zh-CN' ? text['zh-CN'] : text['en-US']

/**
 * Git 之外列给用户的来源：收件箱的子来源、注册的来源（不在了的也列，旧工单还在）。收件箱根目录是旧版的放法，只在开着时列出，
 * 新的接入都是子来源。
 */
export const listedFeeds = (setup: SetupView | undefined): FeedView[] =>
  (setup?.feeds ?? []).filter(feed => feed.id !== 'git' && (feed.id !== 'inbox' || feed.enabled))

/**
 * 补上功能还没开启、因此从没注册过的来源（`offers`），画成与「提供它的插件关着」同一种行。已在清单里的不重复补；
 * 状态还没到时不补，免得开着的来源先闪一下置灰。
 */
export const withOffers = (setup: SetupView | undefined, offers: readonly MessageFeedOffer[]): FeedView[] => {
  const feeds = listedFeeds(setup)
  if (!setup) return feeds
  return [...feeds, ...offers.filter(offer => !feeds.some(feed => feed.id === offer.id)).map((offer): FeedView => ({
    id: offer.id, name: offer.name, builtin: false, enabled: false, available: false, provider: offer.name, options: [], error: null, inbox: null,
  }))]
}

/**
 * 插件来源分成已添加的（列出来）与还能添加的（列在「添加来源」的菜单里）。添加与打开是两回事：设置里有它的开关项就是添加了，值才是开没开。
 * 自定义来源接好就算添加；`pinned` 的始终列出、排在最前，其余按添加的先后（开关项的先后）排。提供它的插件不在、又没处可去开启的，不给添加。
 */
export function splitFeeds(feeds: readonly FeedView[], offers: readonly MessageFeedOffer[], switches: Record<string, boolean>): { added: FeedView[]; addable: FeedView[] } {
  const offerOf = (feed: FeedView) => offers.find(offer => offer.id === feed.id)
  const order = Object.keys(switches)
  // 还没有开关项的（刚接好、宿主还没记下）排最后
  const rank = (feed: FeedView) => offerOf(feed)?.pinned ? -1 : order.includes(feed.id) ? order.indexOf(feed.id) : order.length
  const added = feeds.filter(feed => feed.inbox || feed.id === 'inbox' || feed.enabled || Object.hasOwn(switches, feed.id) || offerOf(feed)?.pinned)
    .sort((a, b) => rank(a) - rank(b))
  return { added, addable: feeds.filter(feed => !added.includes(feed) && (feed.available || offerOf(feed))) }
}

/**
 * Git 来源整体的连接状态。`chosen` 是勾选仓库的托管地址：有一个连上就算连上；没有连上的、还有没出结果的（不在 `hosts` 里）是连接中；
 * 都没连上才算失败。
 */
export function gitStatus(chosen: readonly string[], hosts: readonly GitHostView[]): 'connected' | 'connecting' | 'failed' {
  const views = chosen.map(name => hosts.find(host => host.host === name))
  return !views.length || views.some(view => view?.account) ? 'connected' : views.includes(undefined) ? 'connecting' : 'failed'
}

/** 翻译用的一半：`t` 与当前语言（`useMessages` 的结果就是）。 */
export interface Messages { t(key: string, named?: Record<string, unknown>, plural?: number): string; locale(): string }

/** 来源的显示名：移除了的自定义来源统一写「自定义来源」，别的没注册过的只剩 id。 */
export function sourceLabel(id: SourceKind, setup: SetupView | undefined, m: Messages): string {
  if (BUILTIN_SOURCES.includes(id)) return m.t(`filters.${id}`)
  const feed: FeedView | undefined = setup?.feeds.find(item => item.id === id)
  if (feed) return localize(feed.name, m.locale())
  // 前缀同宿主一半的 INBOX_PREFIX；界面不能引用宿主一半的运行时代码
  return id.startsWith('inbox-') ? m.t('settings.customSource') : id
}

/** 首页日志的一行。 */
export type LogEntry = { at: number } & (
  | { kind: 'ticket'; id: string; text: string }
  | { kind: 'read'; read: number; picked: number }
  | { kind: 'started'; feed: FeedView }
)
/** 日志列多久以内的、最多几条（产品约束）。 */
const LOG_KEEP_MS = 7 * 86_400_000
const LOG_MAX = 20

/**
 * 首页日志，从新到旧：做好的与完成的事（旧记录没有短句时用标题与汇报、结束的时间）、今天看了多少条消息、开着的来源从什么时候开始关注。
 * 建议、提问与卡住的不列，它们在左列里。
 */
export function activityLog(tickets: readonly TicketView[], setup: Pick<SetupView, 'today' | 'feeds'>, now: number): LogEntry[] {
  const { read, lastAt, picked } = setup.today
  const entries: LogEntry[] = [
    ...tickets.flatMap((ticket): LogEntry[] => {
      const at = ticket.log?.at ?? (ticket.status === 'ready' ? ticket.reportedAt : ticket.status === 'done' ? ticket.endedAt : null)
      return at ? [{ kind: 'ticket', at, id: ticket.id, text: ticket.log?.text ?? ticket.title }] : []
    }),
    ...lastAt !== null ? [{ kind: 'read' as const, at: lastAt, read, picked }] : [],
    ...setup.feeds.flatMap((feed): LogEntry[] => feed.enabled && feed.enabledAt ? [{ kind: 'started', at: feed.enabledAt, feed }] : []),
  ]
  return entries.filter(entry => now - entry.at <= LOG_KEEP_MS).sort((a, b) => b.at - a.at).slice(0, LOG_MAX)
}

/** 左栏搜索：标题、起因（人、会话名或 Issue / MR 标题）与评估写的打算，不分大小写。 */
export function visibleTickets(tickets: readonly TicketView[], search: string): TicketView[] {
  const query = search.trim().toLocaleLowerCase()
  const text = (ticket: TicketView) => [ticket.title, ticket.origin?.author, ticket.origin?.title, ticket.judgment].join('\n').toLocaleLowerCase()
  return query ? tickets.filter(ticket => text(ticket).includes(query)) : [...tickets]
}

/**
 * 列表的三段，状态名只写在段标题上：新进展（建议，与要你回答、做好了、卡住了）、处理中（在做与排队）、已完成（已结束的三种）。
 * 前两段按最近一次汇报（没有时按更新时间）从新到旧，已完成按结束时间从新到旧。
 */
export type Section = 'needsMe' | 'running' | 'ended'
export const SECTIONS: readonly Section[] = ['needsMe', 'running', 'ended']
export const sectionOf = (status: TicketStatus): Section | undefined => {
  const group = groupOf(status)
  return group === 'suggested' ? 'needsMe' : group
}

export function ticketSections(tickets: readonly TicketView[]): Record<Section, TicketView[]> {
  const recent = (ticket: TicketView) => ticket.reportedAt ?? ticket.updatedAt
  const ended = (ticket: TicketView) => ticket.endedAt ?? ticket.updatedAt
  const pick = (section: Section) => tickets.filter(ticket => sectionOf(ticket.status) === section)
  return {
    needsMe: pick('needsMe').sort((a, b) => recent(b) - recent(a)),
    running: pick('running').sort((a, b) => recent(b) - recent(a)),
    ended: pick('ended').sort((a, b) => ended(b) - ended(a)),
  }
}

export type Runtime = ReturnType<typeof createRuntime>

/** 页面按「在等谁」分的组。每种状态归哪一组只在这里写一次，列表与侧栏排序都按它。 */
export type TicketGroup = 'needsMe' | 'running' | 'suggested' | 'ended'
export const GROUP: Record<TicketStatus, TicketGroup> = {
  suggested: 'suggested',
  queued: 'running', running: 'running',
  waiting: 'needsMe', ready: 'needsMe', blocked: 'needsMe',
  done: 'ended', dropped: 'ended', dismissed: 'ended',
}
/** 宿主还没把旧状态改过来时（如旧版本的 `failed`）不归任何一组。 */
export const groupOf = (status: TicketStatus): TicketGroup | undefined => GROUP[status]

/** 选中的工单：已不在宿主推来的清单里（如已结束的超出最近 50 个）时当作没选。 */
export const selectedTicket = ({ snapshot, selected }: Bindings): TicketView | null =>
  (selected && snapshot?.tickets.find(ticket => ticket.id === selected)) || null

/** 读不出状态或设置时先自动重试，间隔依次拉长；都失败了才给用户看提示和「重试」。多半是宿主重启、插件热更新，几秒内会好。 */
export const RETRY_DELAYS: readonly number[] = [2_000, 5_000, 10_000]

export function createRuntime(onChange: () => void = () => {}) {
  // 页面主列挂着的实例数：在页内再点导航栏图标时才回到默认页，从别处打开页面不动选中
  let viewing = 0
  let bindings: Bindings = { host: null, snapshot: null, retryWatch: null, selected: null, closed: { needsMe: false, running: false, ended: true }, search: '' }
  const listeners = new Set<() => void>()
  const publish = (next: Partial<Bindings>) => {
    bindings = { ...bindings, ...next }
    for (const listener of listeners) listener()
    onChange()
  }
  /**
   * 选中一个工单。页面左栏点行用它；聊天标题栏的「← 主动助理」给 `reveal`：被搜索藏起来时清掉搜索词、
   * 所在的段收着时展开，让它在列表里看得见。
   */
  function select(id: string | null, reveal = false) {
    const next: Partial<Bindings> = {}
    if (id !== bindings.selected) next.selected = id
    const ticket = reveal && id ? bindings.snapshot?.tickets.find(item => item.id === id) : undefined
    if (ticket) {
      if (!visibleTickets([ticket], bindings.search).length) next.search = ''
      const section = sectionOf(ticket.status)
      if (section && bindings.closed[section]) next.closed = { ...bindings.closed, [section]: false }
    }
    if (Object.keys(next).length) publish(next)
  }
  return {
    getSnapshot: () => bindings,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** 绑定宿主一半并订阅状态，返回解绑；解绑时只撤掉自己（旧代迟到的解绑不撤新代）。 */
    bindHost(port: HostPort): () => void {
      let stop: (() => void) | undefined
      let generation = 0
      // 自动重试过几次；收到状态或用户手动重试时清零
      let attempts = 0
      let timer: ReturnType<typeof setTimeout> | undefined
      // 订阅出错时不要把旧来源当成还在运行。重试时旧流迟到的状态与失败均丢弃。
      const watch = () => {
        if (bindings.host !== port) return
        const current = ++generation
        clearTimeout(timer)
        stop?.()
        publish({ snapshot: null, retryWatch: null })
        const live = () => generation === current && bindings.host === port
        stop = port.watch(snapshot => { if (live()) { attempts = 0; publish({ snapshot }) } }, () => {
          if (!live()) return
          const delay = RETRY_DELAYS[attempts++]
          if (delay === undefined) publish({ snapshot: null, retryWatch: () => { attempts = 0; watch() } })
          else { publish({ snapshot: null }); timer = setTimeout(watch, delay) }
        })
      }
      publish({ host: port, snapshot: null, retryWatch: null })
      watch()
      return () => {
        generation++
        clearTimeout(timer)
        stop?.()
        if (bindings.host === port) publish({ host: null, snapshot: null, retryWatch: null })
      }
    },
    select,
    setSearch(search: string) {
      if (search !== bindings.search) publish({ search })
    },
    /** 页面托管的会话（`view.session`）：选中工单的会话；没选、是建议或会话还没建时为 null。 */
    session: (): string | null => {
      const ticket = selectedTicket(bindings)
      return ticket?.status === 'queued' && ticket.awaitingBrief ? null : ticket?.sessionId ?? null
    },
    toggleSection(section: Section) { publish({ closed: { ...bindings.closed, [section]: !bindings.closed[section] } }) },
    /** 主列挂上时调用，返回卸下时的清理。 */
    mountView() { viewing++; return () => { viewing-- } },
    /** 导航栏图标被点（`view.onOpen`）：已在页内时清掉选中，主列回到默认页。 */
    reopen() { if (viewing) select(null) },
    dispose() { listeners.clear() },
  }
}
