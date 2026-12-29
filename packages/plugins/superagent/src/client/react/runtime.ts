/**
 * 界面一半的运行时：持有宿主一半的调用端口，以及宿主推来的页面状态。宿主一半还没就绪时 `host` 为 null，
 * 页面与设置据此显示读取中的样子。快照只在变化时换新引用，供 useSyncExternalStore 订阅。
 */
import type { MessageFeedOffer } from '@ftai/plugin-sdk-internal/app'
import type { DefaultModels, FeedChoice, FeedView, GitHostView, LeftoverBranch, Localized, Mode, Settings, SettingsView, SetupView, Snapshot, SnapshotUpdate, SourceKind, TicketAction, TicketView } from '../../types.ts'

export interface HostPort {
  settingsView(): Promise<SettingsView>
  defaultModels(): Promise<DefaultModels>
  saveSettings(settings: Settings): Promise<Settings>
  /** 移除一个来源，连同只来自它的事项；收件箱子来源的文件一起删。 */
  removeSource(id: string): Promise<void>
  /** 移除这个来源会不会删掉没合并的代码改动。 */
  sourceRemoval(id: string): Promise<boolean>
  /** 闲置的分支：没合并，worktree 已经拆了，对话也归档了。 */
  leftoverBranches(): Promise<LeftoverBranch[]>
  /** 删掉这些事项留下的分支，返回没删成的事项。 */
  clearBranches(ticketIds: string[]): Promise<string[]>
  /** 应用里的项目变了：清掉已移除项目的事项。`confirmed` 是确认框里提示过的项目，没合并的改动也删。 */
  projectsChanged(confirmed: string | null): Promise<void>
  /** 用户见过说明、确认要删这些会话了：没合并的改动也删。 */
  confirmDeletion(sessionIds: string[]): Promise<void>
  /** 用户正开着哪个事项；关上时为 null。 */
  viewing(id: string | null): Promise<void>
  /** 存下用户改的说明；失败时抛 {@link RemoteFailure}。 */
  saveInstructions(text: string): Promise<void>
  /** 用户正在编辑说明，这期间助理不能改；几分钟没再报就自动解除。 */
  editingInstructions(on: boolean): Promise<void>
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
  /** 打开当前账户的主对话；好了之后会话 id 随状态推来。失败时抛 {@link RemoteFailure}。 */
  openChat(): Promise<void>
  /** 主对话的选项点选并确认：当作用户发了这一条。 */
  chatAnswer(index: number): Promise<void>
  /** 回看提示的两个按钮：`go` 时回看，否则跳过。 */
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

/** 右侧面板的两个标签。 */
export type Tab = 'activity' | 'custom'

export interface Bindings {
  host: HostPort | null
  /** 宿主推来的最新状态；没开或还没到时为 null。 */
  snapshot: Snapshot | null
  retryWatch: (() => void) | null
  /** 打开着的事项，画在主对话上的小窗里。只在内存里，重启后不选。 */
  selected: string | null
  /** 小窗铺满。每次打开都从小窗开始。 */
  enlarged: boolean
  tab: Tab
  /** 用户自己开合的右侧面板；null 时按窗口宽窄与是否在选来源决定。只在内存里。 */
  panel: boolean | null
  /** 面板铺满整页，对话被盖住（拖到最宽以外）。只在内存里。 */
  full: boolean
  /** 右侧面板的宽度（像素），用户拖过就记住；页面放不下时显示得窄一些，这里不变。 */
  panelWidth: number
  /** 页面够宽，面板能与对话并排。 */
  wide: boolean
  /** 主对话中间正在请用户选来源（第一次使用）：面板先收着。 */
  choosing: boolean
  /** 等主对话打开后填进输入框的话与附件（添加、修改来源，示例）；填好就清掉。 */
  prefill: { text: string; paths: readonly string[] } | null
}

/** 内置来源：名字按 id 翻译（`filters.<id>`），注册的来源显示自己给的名字。 */
export const BUILTIN_SOURCES: readonly SourceKind[] = ['git', 'inbox']

/** 往年的日期带上年份，今年的省掉。 */
export const yearOf = (at: number) => new Date(at).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' as const }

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

/** 事项详情里「来源」一行放得下的宽度，汉字算 2、其他算 1。 */
const PLACE_WIDTH = 34

/**
 * 事项具体从哪来，写在来源图标后面：Git 写项目名与编号，别的写来源给的标题（群名、对方姓名）。标题是来源自己填的，
 * 一行放不下的多半是内容而不是位置，不截断，改写来源名 `name`；没有标题时也是。
 */
export function sourcePlace(origin: NonNullable<TicketView['origin']>, name: string): string {
  const place = origin.source === 'git'
    ? origin.git?.ref.split('/').at(-1)!.replace(/[!#]\d+$/, ' $&') ?? ''
    : origin.title.replace(/\s+/g, ' ').trim()
  const width = [...place].reduce((sum, char) => sum + (char >= '\u1100' ? 2 : 1), 0)
  return place && width <= PLACE_WIDTH ? place : name
}

/** 收进「已处理」的：助理说解决了、不用处理，或用户说不用管了。 */
export const isHandled = (ticket: Pick<TicketView, 'status'>): boolean => ticket.status === 'done' || ticket.status === 'dropped' || ticket.status === 'dismissed'

/** 把推来的变化并进手里的清单，得到完整的状态。清单不保证顺序，列出时按 {@link byDay} 排。 */
export function applyChanges(): (update: SnapshotUpdate) => Snapshot {
  let tickets = new Map<string, TicketView>()
  return ({ removed, ...state }) => {
    if (!removed) tickets = new Map()
    for (const ticket of state.tickets) tickets.set(ticket.id, ticket)
    for (const id of removed ?? []) tickets.delete(id)
    return { ...state, tickets: [...tickets.values()] }
  }
}

/** 移除项目 `path` 会不会连带删掉事项。状态还没推来时查不准，按会算：宁可多提醒一句。 */
export const projectHasTickets = (snapshot: Snapshot | null, path: string): boolean =>
  !snapshot || snapshot.tickets.some(ticket => ticket.repo === path)

/** 「活动」默认列多久以内有互动的（产品约束，同宿主一半的 ACTIVE_MS）；更早的用搜索找。 */
const ACTIVE_MS = 7 * 86_400_000

/** 搜索：标题、起因（人、会话名或 Issue / MR 标题）、现状与评估写的打算，不分大小写。 */
export function matchTickets(tickets: readonly TicketView[], search: string): TicketView[] {
  const query = search.trim().toLocaleLowerCase()
  const text = (ticket: TicketView) => [ticket.title, ticket.origin?.author, ticket.origin?.title, ticket.subtitle, ticket.judgment].join('\n').toLocaleLowerCase()
  return query ? tickets.filter(ticket => text(ticket).includes(query)) : [...tickets]
}

export interface DayGroup { day: number; tickets: TicketView[] }
/** 按最后一次互动的日期分组，日期与组内都从新到旧；`day` 是那天零点。没有事项的日期不出现。 */
export function byDay(tickets: readonly TicketView[]): DayGroup[] {
  const groups: DayGroup[] = []
  for (const ticket of [...tickets].sort((a, b) => b.activeAt - a.activeAt)) {
    const day = new Date(ticket.activeAt).setHours(0, 0, 0, 0)
    const last = groups.at(-1)
    if (last?.day === day) last.tickets.push(ticket)
    else groups.push({ day, tickets: [ticket] })
  }
  return groups
}

/** 前 `count` 件，仍按日期分组。 */
export function firstOf(groups: readonly DayGroup[], count: number): DayGroup[] {
  const shown: DayGroup[] = []
  for (const { day, tickets } of groups) {
    if (count <= 0) break
    shown.push({ day, tickets: tickets.slice(0, count) })
    count -= tickets.length
  }
  return shown
}

/** 「活动」的两部分：正在处理与等用户决定的（默认最近 7 天，正在处理的不论多久），与「已处理」。搜索时都不限时间。 */
export function activity(tickets: readonly TicketView[], search: string, now: number): { open: DayGroup[]; handled: DayGroup[] } {
  const shown = matchTickets(tickets, search), all = !!search.trim()
  return {
    open: byDay(shown.filter(ticket => !isHandled(ticket) && (all || ticket.status === 'running' || ticket.status === 'queued' || now - ticket.activeAt <= ACTIVE_MS))),
    handled: byDay(shown.filter(isHandled)),
  }
}

/** 右侧面板最窄的宽度，也是默认宽度；拖到最宽时给对话留的宽度。都同应用的右侧栏。 */
export const PANEL_MIN = 320, CHAT_RESERVE = 352
/** 拖过头时收起与铺满的吸附距离：最窄宽度的一半，同应用的右侧栏。 */
const PANEL_SNAP = PANEL_MIN / 2

/** 拖动时按指针给出、没夹进范围的宽度决定面板的样子：不足 160 收起，对话剩不到 160 铺满，其余是夹进范围的宽度。 */
export function panelDrag(size: number, page: number): 'closed' | 'full' | number {
  const max = Math.max(PANEL_MIN, page - CHAT_RESERVE)
  if (size < PANEL_SNAP) return 'closed'
  if (size > max && page - size < PANEL_SNAP) return 'full'
  return Math.min(max, Math.max(PANEL_MIN, size))
}

/** 右侧面板此刻显不显示。 */
export const panelShown = ({ panel, wide, choosing }: Pick<Bindings, 'panel' | 'wide' | 'choosing'>): boolean => panel ?? (wide && !choosing)

export type Runtime = ReturnType<typeof createRuntime>

/** 选中的工单：已不在宿主推来的清单里（如删掉了）时当作没选。 */
export const selectedTicket = ({ snapshot, selected }: Bindings): TicketView | null =>
  (selected && snapshot?.tickets.find(ticket => ticket.id === selected)) || null

/** 事项能打开的会话：还没有、或刚建好还没开始时为 null，这时只有开场白卡片。 */
export const ticketSession = (ticket: TicketView | null): string | null =>
  !ticket || (ticket.status === 'queued' && ticket.awaitingBrief) ? null : ticket.sessionId

/** 读不出状态或设置时先自动重试，间隔依次拉长；都失败了才给用户看提示和「重试」。多半是宿主重启、插件热更新，几秒内会好。 */
export const RETRY_DELAYS: readonly number[] = [2_000, 5_000, 10_000]

export function createRuntime(onChange: () => void = () => {}) {
  // 页面挂着的实例数：在页内再点导航栏图标时才回到主对话，从别处打开页面不动选中
  let viewing = 0
  let watched: string | null = null, reporting = false
  let bindings: Bindings = { host: null, snapshot: null, retryWatch: null, selected: null, enlarged: false, tab: 'activity', panel: null, full: false, panelWidth: PANEL_MIN, wide: true, choosing: false, prefill: null }
  const listeners = new Set<() => void>()
  const publish = (next: Partial<Bindings>) => {
    bindings = { ...bindings, ...next }
    for (const listener of listeners) listener()
    onChange()
  }
  /** 打开一个事项（null 是关上），每次都从小窗开始。它的小窗在对话那一侧，铺满的面板要让开；窄的时候面板盖在对话上，收起来。 */
  function select(id: string | null) {
    if (id !== bindings.selected || (id && bindings.full)) publish({ selected: id, enlarged: false, ...id ? { full: false, ...bindings.wide ? {} : { panel: null } } : {} })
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
        stop = port.watch(snapshot => {
          if (!live()) return
          attempts = 0
          publish({ snapshot })
        }, () => {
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
    enlarge(enlarged: boolean) { if (enlarged !== bindings.enlarged) publish({ enlarged }) },
    setTab(tab: Tab) { if (tab !== bindings.tab) publish({ tab }) },
    togglePanel() { publish({ panel: !panelShown(bindings), full: false }) },
    /** 面板铺满整页，或退回原来的宽度。 */
    setFull(full: boolean) { if (full !== bindings.full) publish({ full, panel: true }) },
    /** 偏好里读到的可能不是有效的宽度，不认就保持原样。 */
    setPanelWidth(width: unknown) { if (typeof width === 'number' && width >= PANEL_MIN && width !== bindings.panelWidth) publish({ panelWidth: width }) },
    /** 宽窄变了：用户之前的开合是对那个宽度说的，回到默认。 */
    setWide(wide: boolean) { if (wide !== bindings.wide) publish({ wide, panel: null, full: false }) },
    setChoosing(choosing: boolean) { if (choosing !== bindings.choosing) publish({ choosing }) },
    /** 回到主对话；给了 `prefill` 时会话打开后填进输入框，不发送。 */
    showChat(prefill?: string, paths: readonly string[] = []) { publish({ selected: null, full: false, ...prefill ? { prefill: { text: prefill, paths } } : {} }) },
    prefilled() { if (bindings.prefill !== null) publish({ prefill: null }) },
    /** 页面托管的会话（`view.session`），右栏跟着它：打开着的事项的会话；没打开事项，或它还没有会话时是主对话。 */
    session: (): string | null => ticketSession(selectedTicket(bindings)) ?? bindings.snapshot?.chat.sessionId ?? null,
    /** 页面挂上时调用，返回卸下时的清理。 */
    mountView() { viewing++; return () => { viewing-- } },
    /**
     * 用户正看着哪件事项（页面的小窗，或从侧栏打开的它的对话），`null` 是没有。换一件时先后报「离开」与「打开」，各发一次请求到达的先后不保证：
     * 「离开」后到的话，刚放回来的对话又被归档。所以同一刻的合成一次，发完一次再发下一次，最后总是停在最新的那件。
     */
    watch(id: string | null) {
      watched = id
      if (reporting) return
      reporting = true
      queueMicrotask(async () => {
        let sent: string | null
        do {
          sent = watched
          await bindings.host?.viewing(sent).catch(() => {})
        } while (sent !== watched)
        reporting = false
      })
    },
    /** 导航栏图标被点（`view.onOpen`）：已在页内时关上打开着的事项。 */
    reopen() { if (viewing) select(null) },
    dispose() { listeners.clear() },
  }
}
