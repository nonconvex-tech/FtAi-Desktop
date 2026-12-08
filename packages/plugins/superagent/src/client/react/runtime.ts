/**
 * 界面一半的运行时：持有宿主一半的调用端口，以及宿主推来的页面状态。功能关着时宿主一半不加载，`host` 为 null，
 * 页面与设置据此显示关着的样子。快照只在变化时换新引用，供 useSyncExternalStore 订阅。
 */
import type { DefaultModels, FeedChoice, FeedView, GitHostView, Localized, Mode, Settings, SettingsView, SetupView, Snapshot, SourceKind, TicketAction, TicketStatus, TicketView, UnappliedChanges } from '../../types.ts'

export interface HostPort {
  settingsView(): Promise<SettingsView>
  defaultModels(): Promise<DefaultModels>
  saveSettings(settings: Settings): Promise<Settings>
  setMode(mode: Mode): Promise<void>
  /** 失败时抛 {@link RemoteFailure}。 */
  setGitToken(host: string, token: string): Promise<GitHostView>
  clearGitToken(host: string): Promise<GitHostView[]>
  ticketAction(id: string, action: TicketAction): Promise<void>
  unappliedChanges(id: string): Promise<UnappliedChanges | null>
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
  /** 页面左栏选中的工单；主列显示它的会话（建议显示评估写的打算）。只在内存里，重启后不选。 */
  selected: string | null
  /** 左栏收起的分组；已结束默认收起。 */
  collapsed: ReadonlySet<TicketGroup>
  /** 左栏的筛选（分组与来源两组，各自单选、可以叠加）与搜索词；只在内存里。 */
  filter: TicketFilter
  search: string
}

/** 左栏的筛选：只看某个分组、只看某个来源，`all` 是不筛。 */
export interface TicketFilter {
  group: 'all' | TicketGroup
  source: 'all' | SourceKind
}
export const NO_FILTER: TicketFilter = { group: 'all', source: 'all' }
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

/** 来源筛选的选项：全部、Git 与 {@link listedFeeds}。 */
export const sourceFilters = (setup: SetupView | undefined): TicketFilter['source'][] =>
  ['all', 'git', ...listedFeeds(setup).map(feed => feed.id)]

/** 翻译用的一半：`t` 与当前语言（`useMessages` 的结果就是）。 */
export interface Messages { t(key: string, named?: Record<string, unknown>, plural?: number): string; locale(): string }

/** 来源的显示名：没注册过的来源只剩 id。 */
export function sourceLabel(id: SourceKind, setup: SetupView | undefined, m: Messages): string {
  if (BUILTIN_SOURCES.includes(id)) return m.t(`filters.${id}`)
  const feed: FeedView | undefined = setup?.feeds.find(item => item.id === id)
  return feed ? localize(feed.name, m.locale()) : id
}

/** 来源在（注册着）、并且开关开着。 */
export const feedOn = (setup: SetupView, id: SourceKind) => setup.feeds.some(feed => feed.id === id && feed.available && feed.enabled)

/** 左栏列出的工单：按分组与来源筛选，搜索标题、起因（人、会话名或 Issue / MR 标题）与评估写的打算，不分大小写。 */
export function visibleTickets(tickets: readonly TicketView[], filter: TicketFilter, search: string): TicketView[] {
  const query = search.trim().toLocaleLowerCase()
  const text = (ticket: TicketView) => [ticket.title, ticket.origin?.author, ticket.origin?.title, ticket.judgment].join('\n').toLocaleLowerCase()
  return tickets.filter(ticket => (filter.group === 'all' || groupOf(ticket.status) === filter.group)
    && (filter.source === 'all' || ticket.origin?.source === filter.source)
    && (!query || text(ticket).includes(query)))
}

export type Runtime = ReturnType<typeof createRuntime>

export type Tone = 'ok' | 'off' | 'warn'
interface SourceLine { tone: Tone; text: string }

/** Git 的一句话状态，给左栏顶部的配置提示。 */
export function describeGit(setup: SetupView, t: Messages['t'], n: (value: number) => string): SourceLine {
  // 有一个地址连不上就提示它（多个时只提第一个，进设置页看全部）
  const broken = setup.hosts.find(host => host.error)
  return !feedOn(setup, 'git') || !setup.repos.length || !setup.hosts.length ? { tone: 'off', text: t('setup.gitOff') }
    : broken ? { tone: 'warn', text: t('setup.gitError', { host: broken.host, reason: t(`setup.hostErrors.${broken.error}`) }) }
    : { tone: 'ok', text: t('setup.gitOn', { count: n(setup.repos.length) }, setup.repos.length) }
}

/** 至少一个来源能用：Git 开着并有一个连接正常的地址，或别的来源（收件箱、注册的）在并开着。 */
export const sourceReady = (setup: SetupView) => (feedOn(setup, 'git') && setup.hosts.some(host => !host.error))
  || setup.feeds.some(feed => feed.id !== 'git' && feedOn(setup, feed.id))


/** 页面按「在等谁」分的组。每种状态归哪一组只在这里写一次，列表、侧栏排序与通知都按它。 */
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

export function createRuntime(onChange: () => void = () => {}) {
  // 页面主列挂着的实例数：在页内再点导航栏图标时才回到默认页，从别处打开页面不动选中
  let viewing = 0
  let bindings: Bindings = { host: null, snapshot: null, selected: null, collapsed: new Set<TicketGroup>(['ended']), filter: NO_FILTER, search: '' }
  const listeners = new Set<() => void>()
  const publish = (next: Partial<Bindings>) => {
    bindings = { ...bindings, ...next }
    for (const listener of listeners) listener()
    onChange()
  }
  /**
   * 选中一个工单。页面左栏点行用它；通知与聊天标题栏的「← 主动助理」给 `reveal`：被筛选或搜索藏起来时清掉条件、
   * 展开它所在的分组，让它在左栏里看得见（同已安排页点通知）。
   */
  function select(id: string | null, reveal = false) {
    const next: Partial<Bindings> = {}
    if (id !== bindings.selected) next.selected = id
    const ticket = reveal && id ? bindings.snapshot?.tickets.find(item => item.id === id) : undefined
    if (ticket) {
      if (!visibleTickets([ticket], bindings.filter, bindings.search).length) Object.assign(next, { filter: NO_FILTER, search: '' })
      const group = groupOf(ticket.status)
      if (group && bindings.collapsed.has(group)) next.collapsed = new Set([...bindings.collapsed].filter(item => item !== group))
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
      publish({ host: port, snapshot: null })
      const stop = port.watch(snapshot => { if (bindings.host === port) publish({ snapshot }) }, () => {})
      return () => {
        stop()
        if (bindings.host === port) publish({ host: null, snapshot: null })
      }
    },
    select,
    /** 改分组或来源中的一项，另一项不动。 */
    setFilter(change: Partial<TicketFilter>) {
      const filter = { ...bindings.filter, ...change }
      if (filter.group !== bindings.filter.group || filter.source !== bindings.filter.source) publish({ filter })
    },
    setSearch(search: string) {
      if (search !== bindings.search) publish({ search })
    },
    /** 页面托管的会话（`view.session`）：选中工单的会话；没选、是建议或会话还没建时为 null。 */
    session: (): string | null => selectedTicket(bindings)?.sessionId ?? null,
    toggleGroup(group: TicketGroup) {
      const collapsed = new Set(bindings.collapsed)
      if (!collapsed.delete(group)) collapsed.add(group)
      publish({ collapsed })
    },
    /** 主列挂上时调用，返回卸下时的清理。 */
    mountView() { viewing++; return () => { viewing-- } },
    /** 导航栏图标被点（`view.onOpen`）：已在页内时清掉选中，主列回到默认页（功能名与说明）。 */
    reopen() { if (viewing) select(null) },
    dispose() { listeners.clear() },
  }
}
