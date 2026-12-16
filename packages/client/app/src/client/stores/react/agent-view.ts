import { createStore, type StoreApi } from 'zustand/vanilla'
import type { PersistenceService } from '@/types/persistence'
import { AGENT_VIEW_CORNERS, AGENT_VIEW_DEFAULT_CORNER, AGENT_VIEW_DEFAULT_WIDTH, clampAgentViewWidth, type AgentViewCorner } from '@/lib/agent-view/agent-view-geometry'
import { coversContainer, coverWithLastFrame, createSourceContainer, keepLastFrame } from '@/lib/agent-view/agent-view-last-frame'
import { AGENT_VIEW_DONE_LINGER_MS, AGENT_VIEW_KEYS, AGENT_VIEW_STACK_LIMIT, AGENT_VIEW_UNSEEN_DELAY_MS, type AgentViewCard, type AgentViewSessionMode, type AgentViewSource } from '@/lib/agent-view/agent-view-source'
import { logger } from '@/lib/logger'

/** 一次拖动（松手给吸附到的角）或调大小（松手给长边）。 */
export interface AgentViewGesture<T> {
  /** 松手：这时才生效。这次手势已被核心结束（卡片退场、切了对话）或已经松过手时什么都不做。 */
  release(value: T): Promise<void>
  /** 中途放弃（Esc、组件卸载）：结束，角与大小不变。 */
  cancel(): void
}

/** 叠放里的一张卡片：`key` 跨画面源唯一（不同画面源的卡片 id 可能相同），组件按它挂容器。 */
interface StackEntry {
  key: string
  card: AgentViewCard
}

/** 画中画要显示的一张卡片。 */
export interface AgentViewEntry extends StackEntry {
  /**
   * 这张卡片此刻有没有画面。组件只画有画面的，没画面的不占叠放的层数：
   * - 在最前、正在取流：画面源交出了画面（`mount` 的 `onPicture`），或者它上次留下的那一帧还盖在容器上
   *   （新的一路还没交出画面时先用它顶着；画面源在完成态不再取流时一直是它）；
   * - 不在取流：留着它上次停流时的最后一帧（停流时有画面才留）。
   * 没画面的卡片仍列在 `cards` 里：最前那张要照常挂容器取流，才等得到第一帧。
   */
  hasPicture: boolean
}

/** 正在取的一路：画面源挂进的容器、停止函数（只调一次），以及它交出的画面（还没画出来、画面没了时为 null）。 */
interface Stream {
  container: HTMLElement
  stop: () => void
  picture: HTMLVideoElement | HTMLCanvasElement | null
}

export interface AgentViewState {
  /** 偏好已读完。 */
  ready: boolean
  /** 「总是隐藏画中画」。 */
  alwaysHide: boolean
  /** 按对话记的显示或隐藏。 */
  sessions: Readonly<Record<string, AgentViewSessionMode>>
  /**
   * 停的角：默认右上角，拖动松手吸附到最近的角。不写偏好：同一轮里收起再展开、切走再切回保持，
   * 当前对话新一轮开始（从没有进行中的卡片变成有）与重启应用回到右上角。
   */
  corner: AgentViewCorner
  /**
   * 卡片的长边（横版是宽、竖版是高），已夹进 240～400，默认 272。调过的大小记进偏好 `agentView.width`，新一轮、重启应用都保持
   * （恢复最初的做法）。
   */
  width: number
  /** 当前对话是否收成胶囊。收起状态按对话分、只在内存里，不记进偏好；这个对话下一轮开始时重新展开。 */
  collapsed: boolean
  /** 正在拖动或调大小；核心结束它（卡片退场、切了对话）时回到 null，组件据此停止跟手。 */
  gesture: 'drag' | 'resize' | null
  /**
   * 画中画此刻是否在场（展开或胶囊）：当前对话有未退场、没被压掉的卡片，并且显示条件成立。
   * 展开着、卡片都没画面时也为 true：组件照常给最前那张挂容器取流，只是一张都不画出来。
   */
  visible: boolean
  /**
   * 当前对话要显示的卡片：最近操作的在前，最多 `AGENT_VIEW_STACK_LIMIT` 张，已退场的、被压掉的不在其中，没画面的在其中
   * （`hasPicture` 为 false，组件不画）。不出现时为空。
   * 收起成胶囊时也是整叠：胶囊里显示几个图标由组件截（`AGENT_VIEW_CAPSULE_ICONS`），不在这里截。
   * 用户点了后面的卡片时它排到最前，直到 agent 下一次操作（任一张卡片的操作时刻变新）为止。
   */
  cards: readonly AgentViewEntry[]
  /** 对话顶栏要出现「操控中」图标的对话：这个对话有卡片，并且画中画被隐藏。 */
  indicators: ReadonlySet<string>
  /**
   * 当前对话的画中画开着（没隐藏、有卡片）却看不见满 `AGENT_VIEW_UNSEEN_DELAY_MS` 时为这个对话的 id，否则为 null
   * ：展开着而卡片一张有画面的都没有，或者组件报四个角都放不下（`setStranded`）。
   * 顶栏照样出「操控中」，点它转到被控的窗口或标签（`focusFront`）。收起成胶囊时胶囊看得见，不算（放不下的除外）。
   */
  unseen: string | null
}

/**
 * 画中画核心：汇总各画面源的卡片，决定显示谁、什么时候显示、什么时候取流，并读写偏好。
 * 不依赖 React；组件只读 `store`、调用下面的操作，并为每张显示出来的卡片挂一个容器（`attach`）。
 */
export interface ReactAgentView {
  store: StoreApi<AgentViewState>
  /** 读偏好；重复调用返回同一个 Promise。 */
  connect(): Promise<void>
  /** 登记一个画面源，返回撤销函数；撤销后它的卡片立刻消失并停止取流。 */
  addSource(source: AgentViewSource): () => void
  /** 当前打开着的主对话（侧聊不算）；在新聊天页或没有对话时为 null。 */
  setCurrentSession(sessionId: string | null): void
  /**
   * 正在跑的对话：连同当前对话一起订阅卡片，用于记下首次默认值与「隐藏全部在跑的对话」。
   * 本轮已结束、卡片还在 30 秒退场期的对话，即使不在这份名单里也仍算在跑。
   */
  setRunningSessions(sessionIds: readonly string[]): void
  /**
   * 这个画面源里正直接显示在窗口里的卡片 id（如浏览器侧栏正显示着的被控标签），整组替换。
   * 被压掉的卡片不显示、不取流、不算隐藏、不出现「操控中」，也不占叠放名额。
   */
  setSuppressed(source: AgentViewSource, cardIds: ReadonlySet<string>): void
  /** 会话被接替（换成新的会话 id）：这个对话记的显示/隐藏跟到新会话。卡片由画面源自己迁过去。 */
  moveSession(oldId: string, newId: string): Promise<void>
  /**
   * 组件为一张卡片提供画面层（React 不管它的子节点），返回撤销函数。核心在里面放交给画面源的容器与留下的最后一帧，
   * 按显示条件对卡片调用 `mount` 或停止取流。没画面的卡片也要挂：最前那张靠它取流、等第一帧。
   */
  attach(key: string, frame: HTMLElement): () => void
  /** 组件报这个对话的画中画四个角都放不下、整个没显示出来；放得下了再报 false。只看当前对话报的。 */
  setStranded(sessionId: string, stranded: boolean): void
  /** 顶栏「操控中」在画中画看不见时被点：转到叠放最前那张卡片的窗口或标签，同点画中画最前那张（它没画面时也是它）。 */
  focusFront(): void
  /** 点「收起」：当前对话缩成胶囊，停止取流。 */
  collapse(): void
  /** 点胶囊：当前对话原地展开，恢复取流。 */
  expand(): void
  /**
   * 用户点了后面的卡片：它挪到最前、开始取流，原来最前的那张留最后一帧、停流；不切到那个窗口或标签（点最前那张才切）。
   * agent 下一次操作时排序回到按最近操作。
   */
  bringToFront(key: string): void
  /** 开始拖动画中画；松手时给吸附到的角。 */
  beginDrag(): AgentViewGesture<AgentViewCorner>
  /** 开始拖调大小手柄；松手时给长边（核心再夹进 240～400）。 */
  beginResize(): AgentViewGesture<number>
  /** 「只隐藏这个对话」。 */
  hideSession(sessionId: string): Promise<void>
  /** 「隐藏全部在跑的对话」：此刻有卡片的对话（含卡片还在 30 秒退场期的）都记成隐藏，并打开全局开关。 */
  hideAllRunning(): Promise<void>
  /** 点对话顶栏的「操控中」：全局开关开着就关掉，再把这个对话记成显示。 */
  showSession(sessionId: string): Promise<void>
  /** 设置页的「总是隐藏画中画」。 */
  setAlwaysHide(enabled: boolean): Promise<void>
  /** 拖动松手后吸附到的角（不写偏好）。 */
  setCorner(corner: AgentViewCorner): Promise<void>
  /** 调大小手柄调的长边，夹进 240～400 后记进偏好。 */
  setWidth(width: number): Promise<void>
  dispose(): void
}

export function createAgentView(persistence: Pick<PersistenceService, 'get' | 'set'>): ReactAgentView {
  /** 一个登记进来的画面源：按会话缓存它推来的卡片，另记被压掉的卡片 id。 */
  interface SourceEntry {
    source: AgentViewSource
    /** 跨画面源区分卡片的前缀，卡片的 key 是 `前缀:卡片 id`。 */
    prefix: string
    watching: Map<string, () => void>
    cards: Map<string, readonly AgentViewCard[]>
    suppressed: ReadonlySet<string>
  }
  type Gesture = { kind: 'drag' | 'resize'; token: object }
  /** 用户点到最前的卡片，与点的那一刻这个对话里最新的操作时刻：之后有卡片的操作时刻比它新，就是 agent 又操作了。 */
  type FrontPick = { key: string; newest: number }

  const store = createStore<AgentViewState>(() => ({
    ready: false, alwaysHide: false, sessions: {}, corner: AGENT_VIEW_DEFAULT_CORNER, width: AGENT_VIEW_DEFAULT_WIDTH,
    collapsed: false, gesture: null, visible: false, cards: [], indicators: new Set(), unseen: null,
  }))
  const sources: SourceEntry[] = []
  let nextSource = 0
  let current: string | null = null
  let running: ReadonlySet<string> = new Set()
  let ready = false, disposed = false
  let alwaysHide = false, width = AGENT_VIEW_DEFAULT_WIDTH
  let corner: AgentViewCorner = AGENT_VIEW_DEFAULT_CORNER
  let sessions: Record<string, AgentViewSessionMode> = {}
  /**
   * 卡片第一次被看到 done 的时刻，按卡片 key 记（不按会话），退场计时由核心负责。
   * 不按会话记、卡片从会话里消失也不删：会话接替时画面源先把卡片从旧会话撤下、再在新会话里推出来，
   * 计时要接着算；切走又切回来时卡片仍是 done，也要按原来的时刻判断已经退场。只有看到它回到进行中（下一轮）才删。
   */
  const doneAt = new Map<string, number>()
  /** 收起按对话分、只在内存里（不写偏好），重启后都是展开的。 */
  const collapsed = new Set<string>()
  /** 每个对话上一次看到时有没有进行中的卡片：从「没有」变成「有」就是新一轮开始，这时重新展开。 */
  const hadActive = new Map<string, boolean>()
  /** 已被接替的旧会话 id：不再给它记默认值，也不算进「隐藏全部」，免得画面源迁卡片之前给死掉的 id 留下记录。 */
  const replaced = new Set<string>()
  /** 按对话记的用户点到最前的卡片（只在内存里）。 */
  const picks = new Map<string, FrontPick>()
  /** 核心在组件给的画面层里放的容器（交给画面源），以及正在取流的卡片。 */
  const containers = new Map<string, HTMLElement>()
  const streams = new Map<string, Stream>()
  /** 后面的卡片留下的最后一帧，按卡片 key 存：组件换了画面层（收起再展开、切走再切回）时跟过去。 */
  const lastFrames = new Map<string, HTMLCanvasElement>()
  let gesture: Gesture | null = null
  /** 组件报四个角都放不下的对话（只记最近报的一个，只认当前对话）。 */
  let stranded: string | null = null
  /** 当前对话从什么时候起看不见；看得见、换了对话时清掉，满 1 秒才在顶栏出「操控中」。 */
  let unseenSince: { sessionId: string; at: number } | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  let connecting: Promise<void> | undefined

  const live = (key: string, card: AgentViewCard, now: number) => !card.done || now - (doneAt.get(key) ?? now) < AGENT_VIEW_DONE_LINGER_MS
  /** 卡片 key 跨画面源唯一：画面源前缀加卡片 id；前缀同时用来批量找出某个画面源的卡片。 */
  const keyPrefix = (entry: SourceEntry) => `${entry.prefix}:`
  const cardKey = (entry: SourceEntry, card: AgentViewCard) => `${keyPrefix(entry)}${card.id}`
  const hiddenFor = (sessionId: string) => alwaysHide || sessions[sessionId] === 'hidden'

  /** 一个对话此刻还在的卡片（已退场的不算），跨画面源合在一起；`all` 为真时连被压掉的也算。 */
  function liveEntries(sessionId: string, now: number, all: boolean): StackEntry[] {
    const entries: StackEntry[] = []
    for (const entry of sources) for (const card of entry.cards.get(sessionId) ?? []) {
      const key = cardKey(entry, card)
      if (live(key, card, now) && (all || !entry.suppressed.has(card.id))) entries.push({ key, card })
    }
    return entries
  }

  function persist(key: string, value: unknown): Promise<void> {
    return persistence.set(key, value).catch(error => logger.warn('[react:agent-view] preference write failed', { key, error }))
  }

  // 画面源的 watch 会在订阅时同步推一次，推送又要重算状态；重算中途再触发的重算只记一笔，由外层循环补上，避免重入。
  let updating = false, again = false
  function update() {
    if (disposed) return
    if (updating) { again = true; return }
    updating = true
    try { do { again = false; step() } while (again && !disposed) } finally { updating = false }
  }

  function step() {
    const now = Date.now()
    // 订阅范围：当前对话、在跑的对话，以及还有卡片没退场的对话（本轮已结束、还在 30 秒退场期的仍算在跑）。
    // 其余对话不订阅：画面源可能来自宿主的远程推送，每订阅一个会话就是一路推送，不能订阅全部会话。
    const tracked = new Set<string>(running)
    if (current) tracked.add(current)
    for (const entry of sources) for (const sessionId of entry.cards.keys()) if (liveEntries(sessionId, now, true).length) tracked.add(sessionId)
    for (const entry of sources) {
      for (const [sessionId, stop] of [...entry.watching]) if (!tracked.has(sessionId)) { entry.watching.delete(sessionId); entry.cards.delete(sessionId); stop() }
      for (const sessionId of tracked) if (!entry.watching.has(sessionId)) {
        // 先占位再订阅：watch 同步回推时 onCards 要认得这一路。
        entry.watching.set(sessionId, () => {})
        const stop = entry.source.watch(sessionId, cards => onCards(entry, sessionId, cards))
        if (entry.watching.has(sessionId)) entry.watching.set(sessionId, stop); else stop()
      }
    }
    let recorded = false
    for (const sessionId of tracked) {
      const cards = liveEntries(sessionId, now, true)
      // 新一轮开始（从没有进行中的卡片变成有）时重新展开；同一轮里多操作一个标签不算。
      const active = cards.some(entry => !entry.card.done)
      if (active && !hadActive.get(sessionId)) {
        collapsed.delete(sessionId)
        // 当前对话新一轮弹出：拖到的角只在上一轮有效，回到右上角；调过的大小记在偏好里，不重置。
        if (sessionId === current) corner = AGENT_VIEW_DEFAULT_CORNER
      }
      hadActive.set(sessionId, active)
      // 照 Codex：对话第一次有卡片时记下默认值，全局开关开着就记成隐藏；已有记录的不改。偏好读完之前不记，否则会按错的开关记。
      if (ready && cards.length && !(sessionId in sessions) && !replaced.has(sessionId)) { sessions = { ...sessions, [sessionId]: alwaysHide ? 'hidden' : 'shown' }; recorded = true }
    }
    if (recorded) void persist(AGENT_VIEW_KEYS.sessions, sessions)

    const indicators = new Set<string>()
    // 被压掉的卡片不算隐藏：只剩被压掉的卡片时顶栏不出现「操控中」。
    if (ready) for (const sessionId of tracked) if (hiddenFor(sessionId) && liveEntries(sessionId, now, false).length) indicators.add(sessionId)
    const shown = ready && current !== null && !hiddenFor(current)
    const folded = current !== null && collapsed.has(current)
    const stack = shown ? stackFor(current!, now) : []
    const visible = stack.length > 0
    // 此刻还在的卡片（哪个对话里的都算，已退场的不算）：停流时据此决定留不留最后一帧。卡片退场了，它留下的那一帧也不要了。
    const liveKeys = new Set<string>()
    for (const entry of sources) for (const list of entry.cards.values()) for (const card of list) {
      const key = cardKey(entry, card)
      if (live(key, card, now)) liveKeys.add(key)
    }
    for (const [key, kept] of [...lastFrames]) if (!liveKeys.has(key)) { kept.remove(); lastFrames.delete(key) }
    // 先调整取流、留帧，再按调整后的结果算每张卡片有没有画面。
    reconcileStreams(stack, visible && !folded, liveKeys)
    const cards = stack.map(entry => ({ ...entry, hasPicture: hasPicture(entry) }))
    // 整个画中画不再显示、或者展开着却一张有画面的都没有（看不见、点不到）时，直接结束拖动或调大小（角与大小不变）；
    // 叠着几张、其中一张退场或没了画面而别的还在时，不打断。
    if (gesture && !cards.some(entry => entry.hasPicture)) gesture = null
    // 开着却看不见：展开着而一张有画面的都没有（收起时胶囊看得见），或者四个角都放不下。满 1 秒才算，免得等第一帧时顶栏闪一下。
    const invisible = visible && ((!folded && !cards.some(entry => entry.hasPicture)) || stranded === current)
    if (!invisible) unseenSince = undefined
    else if (unseenSince?.sessionId !== current) unseenSince = { sessionId: current!, at: now }
    const unseen = unseenSince && now - unseenSince.at >= AGENT_VIEW_UNSEEN_DELAY_MS ? unseenSince.sessionId : null
    commit({
      ready, alwaysHide, sessions, corner, width, collapsed: folded,
      gesture: gesture?.kind ?? null, visible, cards, indicators, unseen,
    })
    scheduleExpiry(now)
  }

  /**
   * 一个对话叠着显示的卡片：最近操作的在前，取前 `AGENT_VIEW_STACK_LIMIT` 张；用户点到最前的那张排到最前。
   * agent 又操作了（有卡片的操作时刻比点的那一刻新）就不再按用户点的排，回到按最近操作；点的那张不在叠放里了也一样。
   */
  function stackFor(sessionId: string, now: number): StackEntry[] {
    const entries = liveEntries(sessionId, now, false).sort((a, b) => b.card.activeAt - a.card.activeAt).slice(0, AGENT_VIEW_STACK_LIMIT)
    const pick = picks.get(sessionId)
    if (!pick) return entries
    const index = entries.findIndex(entry => entry.key === pick.key)
    if (index < 0 || entries.some(entry => entry.card.activeAt > pick.newest)) { picks.delete(sessionId); return entries }
    return [entries[index]!, ...entries.slice(0, index), ...entries.slice(index + 1)]
  }

  function onCards(entry: SourceEntry, sessionId: string, cards: readonly AgentViewCard[]) {
    if (disposed || !entry.watching.has(sessionId) || !sources.includes(entry)) return
    entry.cards.set(sessionId, cards)
    const now = Date.now()
    for (const card of cards) {
      const key = cardKey(entry, card)
      if (!card.done) doneAt.delete(key)
      else if (!doneAt.has(key)) doneAt.set(key, now)
    }
    update()
  }

  /** 内容没变时不发通知，免得组件白白重渲染。 */
  function commit(next: AgentViewState) {
    const previous = store.getState()
    const same = previous.ready === next.ready && previous.alwaysHide === next.alwaysHide && previous.sessions === next.sessions
      && previous.corner === next.corner && previous.width === next.width && previous.collapsed === next.collapsed
      && previous.gesture === next.gesture && previous.visible === next.visible
      && previous.cards.length === next.cards.length && previous.cards.every((entry, index) => {
        const other = next.cards[index]!
        return entry.key === other.key && entry.card === other.card && entry.hasPicture === other.hasPicture
      })
      && previous.indicators.size === next.indicators.size && [...next.indicators].every(id => previous.indicators.has(id))
      && previous.unseen === next.unseen
    if (!same) store.setState(next, true)
  }

  /**
   * 取流只在画中画展开、并且这个对话正显示着时进行：收起、隐藏、切走、被压掉、超出叠放上限都停。
   * 叠着几张时只有最前那张取流：后面的显示它离开最前时的最后一帧（照 Codex），
   * 轮到最前时再取，离开最前就停。最前那张还没画面时照样取流：组件不画它，但容器照挂。
   * 组件收起时仍为卡片挂着容器，所以停不停由这里决定，不靠组件卸载。卡片对象每次推送都会换新，
   * 但 key 不变就不重启取流（光标、宽高比、图标变化不能让画面闪一下）。
   *
   * 只在 update 的 step 里调用（受重入保护）；dispose 之后 update 不再运行，这里不会被调到。
   */
  function reconcileStreams(stack: readonly StackEntry[], streaming: boolean, liveKeys: ReadonlySet<string>) {
    const front = stack[0]
    const wanted = streaming && front && containers.has(front.key) ? front : undefined
    for (const [key, stream] of [...streams]) if (wanted?.key !== key || containers.get(key) !== stream.container) {
      streams.delete(key)
      keepOrDropLastFrame(key, stream, liveKeys.has(key))
      stopStream(key, stream.stop)
    }
    if (!wanted) return
    const { key, card } = wanted
    const kept = lastFrames.get(key), active = streams.get(key)
    if (active) {
      // 画面源交出了画面：撤掉顶着的那一帧，露出实时画面。完成态同样按画面源报的：它在完成态还取不取流由它定，
      // 不取就一直不交画面，那一帧一直顶着。
      if (kept && active.picture) { kept.remove(); lastFrames.delete(key) }
      return
    }
    const container = containers.get(key)!
    // 留下的那一帧盖到这个容器上面顶着，等新的一路交出画面（换了容器时它还盖在旧容器上）。
    if (kept) coverWithLastFrame(container, kept)
    // 先登记再挂：画面源可能在 mount 里同步交出画面，交了就由 onPicture 再算一遍。
    const stream: Stream = { container, stop: () => {}, picture: null }
    streams.set(key, stream)
    try {
      stream.stop = card.mount(container, picture => onPicture(key, stream, picture))
    } catch (error) {
      // 挂不上：当作挂着、一直没有画面（换一条记录，迟到的 onPicture 认不出它）；离开最前、换了容器时照常收掉，不在每次重算时重挂。
      streams.set(key, { container, stop: () => {}, picture: null })
      logger.warn('[react:agent-view] mount failed', { key, error })
    }
  }

  /** 画面源报这一路此刻的画面（见 `AgentViewCard.mount`）；已经停掉的一路报的不算。 */
  function onPicture(key: string, stream: Stream, picture: HTMLVideoElement | HTMLCanvasElement | null) {
    if (disposed || streams.get(key) !== stream || stream.picture === (picture ?? null)) return
    stream.picture = picture ?? null
    update()
  }

  /**
   * 一路停流时留不留它的最后一帧（从画面源交出的画面拷到核心自己的画布上）。卡片还在（叠到后面、收起、切走、
   * 被压掉、画中画暂时不显示）就留，下次显示时先用这一帧；只留有画面的：还没画出第一帧、取流失败的，留下的只会是
   * 空画布或失败前的旧画面。卡片退场了不留。
   */
  function keepOrDropLastFrame(key: string, stream: Stream, live: boolean) {
    const kept = lastFrames.get(key)
    // 这一路还没交出画面、上次留下的那一帧还盖着它：那一帧就是该留的画面。
    if (live && !stream.picture && coversContainer(stream.container, kept)) return
    kept?.remove(); lastFrames.delete(key)
    if (live && stream.picture) lastFrames.set(key, keepLastFrame(stream.container, stream.picture))
  }

  /** 见 `AgentViewEntry.hasPicture`。在 reconcileStreams 之后调用，按此刻的取流与留帧算。 */
  function hasPicture({ key }: StackEntry): boolean {
    const kept = lastFrames.get(key), stream = streams.get(key)
    if (!stream) return kept !== undefined
    return stream.picture !== null || coversContainer(stream.container, kept)
  }
  function stopStream(key: string, stop: () => void) {
    try { stop() } catch (error) { logger.warn('[react:agent-view] stop failed', { key, error }) }
  }

  /**
   * 只留一个计时器，定在最近要重算的时刻：最近一张卡片退场（过了 30 秒的卡片就不再列出），或者看不见满 1 秒（顶栏出「操控中」）。
   */
  function scheduleExpiry(now: number) {
    clearTimeout(expiryTimer); expiryTimer = undefined
    let next = Infinity
    for (const at of doneAt.values()) { const due = at + AGENT_VIEW_DONE_LINGER_MS; if (due > now && due < next) next = due }
    const unseenDue = unseenSince ? unseenSince.at + AGENT_VIEW_UNSEEN_DELAY_MS : Infinity
    if (unseenDue > now && unseenDue < next) next = unseenDue
    if (Number.isFinite(next) && !disposed) expiryTimer = setTimeout(update, next - now)
  }

  function beginGesture<T>(kind: Gesture['kind'], apply: (value: T) => Promise<void>): AgentViewGesture<T> {
    const token = {}
    // 新手势顶掉旧的；画中画没出现、或一张有画面的都没有（看不见）时不开始，返回的手势松手什么都不做。
    const state = store.getState()
    gesture = state.visible && state.cards.some(entry => entry.hasPicture) ? { kind, token } : null
    update()
    const mine = () => gesture?.token === token
    return {
      async release(value) { if (!mine()) return; gesture = null; update(); await apply(value) },
      cancel() { if (mine()) { gesture = null; update() } },
    }
  }

  async function setCorner(value: AgentViewCorner) {
    if (!AGENT_VIEW_CORNERS.includes(value)) return
    // 不写偏好：每一轮、重启都从右上角打开。
    corner = value; update()
  }
  async function setWidth(value: number) {
    width = clampAgentViewWidth(value); update(); await persist(AGENT_VIEW_KEYS.width, width)
  }
  async function setAlwaysHide(enabled: boolean) {
    alwaysHide = enabled; update(); await persist(AGENT_VIEW_KEYS.alwaysHide, enabled)
  }
  async function setSessionModes(changes: Record<string, AgentViewSessionMode>) {
    sessions = { ...sessions, ...changes }; update(); await persist(AGENT_VIEW_KEYS.sessions, sessions)
  }

  return {
    store,
    connect() {
      return connecting ??= (async () => {
        try {
          // 旧版本记下的停靠角（`agentView.corner`）不再读：每次从右上角打开。长边照旧读。
          const [hide, modes, savedWidth] = await Promise.all([
            persistence.get<unknown>(AGENT_VIEW_KEYS.alwaysHide, false), persistence.get<unknown>(AGENT_VIEW_KEYS.sessions, {}),
            persistence.get<unknown>(AGENT_VIEW_KEYS.width, AGENT_VIEW_DEFAULT_WIDTH),
          ])
          // 偏好可能被旧版本或手工改坏：认不出的值回默认，越界长边夹进范围，不认识的对话记录丢掉。
          // 旧版本记的是宽度 240～640，超过 400 的按 400 显示，但这里不写回：用户下次调大小松手时才写入新值。
          alwaysHide = hide === true
          sessions = parseSessions(modes)
          width = typeof savedWidth === 'number' ? clampAgentViewWidth(savedWidth) : AGENT_VIEW_DEFAULT_WIDTH
        } catch (error) {
          // 读不到偏好也照常工作（按默认值），画中画是旁路能力。
          logger.warn('[react:agent-view] preference read failed', error)
        }
        if (disposed) return
        ready = true; update()
      })()
    },
    addSource(source) {
      const entry: SourceEntry = { source, prefix: `s${nextSource++}`, watching: new Map(), cards: new Map(), suppressed: new Set() }
      sources.push(entry); update()
      return () => {
        const index = sources.indexOf(entry)
        if (index < 0) return
        sources.splice(index, 1)
        for (const stop of entry.watching.values()) stop()
        entry.watching.clear(); entry.cards.clear()
        for (const key of [...doneAt.keys()]) if (key.startsWith(keyPrefix(entry))) doneAt.delete(key)
        update()
      }
    },
    setCurrentSession(sessionId) { current = sessionId; update() },
    setRunningSessions(sessionIds) { running = new Set(sessionIds); update() },
    setSuppressed(source, cardIds) {
      const entry = sources.find(item => item.source === source)
      if (!entry) return
      entry.suppressed = new Set(cardIds); update()
    },
    async moveSession(oldId, newId) {
      if (oldId === newId) return
      replaced.add(oldId); replaced.delete(newId)
      // 收起状态、新一轮的判断与用户点到最前的卡片一起跟过去（都只在内存里）。
      if (collapsed.delete(oldId)) collapsed.add(newId)
      if (hadActive.has(oldId)) { hadActive.set(newId, hadActive.get(oldId)!); hadActive.delete(oldId) }
      const pick = picks.get(oldId)
      if (pick) { picks.delete(oldId); picks.set(newId, pick) }
      if (!(oldId in sessions)) { update(); return }
      // 新 id 已有记录时以旧会话的为准：接替只是换了 id，用户对这个对话的选择不能丢。
      const { [oldId]: mode, ...rest } = sessions
      sessions = { ...rest, [newId]: mode! }
      update(); await persist(AGENT_VIEW_KEYS.sessions, sessions)
    },
    attach(key, frame) {
      // 画面源拿到的是画面层里核心放的容器（只归它），留下的最后一帧盖在容器上面。
      // 走 update 而不直接 mount：画面源 mount 时可能同步推一次新卡片（落点变了，宽高比跟着变），
      // 推送又会触发重算；只有在 update 的重入保护里取流，才不会对同一张卡片 mount 两次。
      const container = createSourceContainer(frame)
      containers.set(key, container)
      // 换了画面层（收起再展开、切走再切回）：这张卡片留下的最后一帧跟过来；它轮到最前时先顶着，新的一路交出画面再撤。
      const kept = lastFrames.get(key)
      if (kept) coverWithLastFrame(container, kept)
      update()
      return () => {
        if (containers.get(key) === container) { containers.delete(key); update() }
        container.remove()
      }
    },
    setStranded(sessionId, value) {
      const next = value ? sessionId : stranded === sessionId ? null : stranded
      if (next === stranded) return
      stranded = next; update()
    },
    focusFront() { store.getState().cards[0]?.card.focus() },
    collapse() { if (current) { collapsed.add(current); update() } },
    expand() { if (current) { collapsed.delete(current); update() } },
    bringToFront(key) {
      const cards = store.getState().cards
      // 只认此刻叠着显示的、不在最前的卡片。
      if (!current || cards[0]?.key === key || !cards.some(entry => entry.key === key)) return
      const newest = Math.max(...liveEntries(current, Date.now(), true).map(entry => entry.card.activeAt))
      picks.set(current, { key, newest })
      update()
    },
    beginDrag: () => beginGesture<AgentViewCorner>('drag', setCorner),
    beginResize: () => beginGesture<number>('resize', setWidth),
    hideSession: sessionId => setSessionModes({ [sessionId]: 'hidden' }),
    async hideAllRunning() {
      // 此刻有卡片的对话都算，包括本轮已结束、卡片还在 30 秒退场期的（它们仍在订阅范围里）。
      const now = Date.now(), changes: Record<string, AgentViewSessionMode> = {}
      for (const entry of sources) for (const sessionId of entry.cards.keys()) if (!replaced.has(sessionId) && liveEntries(sessionId, now, true).length) changes[sessionId] = 'hidden'
      alwaysHide = true
      sessions = { ...sessions, ...changes }; update()
      await Promise.all([persist(AGENT_VIEW_KEYS.sessions, sessions), persist(AGENT_VIEW_KEYS.alwaysHide, true)])
    },
    async showSession(sessionId) {
      // 照 Codex：全局开关开着时点「操控中」先关掉全局开关，再把这个对话记成显示；别的对话的记录不动。
      const wasHidingAll = alwaysHide
      alwaysHide = false
      sessions = { ...sessions, [sessionId]: 'shown' }; update()
      await Promise.all([persist(AGENT_VIEW_KEYS.sessions, sessions), ...(wasHidingAll ? [persist(AGENT_VIEW_KEYS.alwaysHide, false)] : [])])
    },
    setAlwaysHide, setCorner, setWidth,
    dispose() {
      if (disposed) return
      disposed = true
      clearTimeout(expiryTimer); expiryTimer = undefined
      for (const entry of sources) { for (const stop of entry.watching.values()) stop(); entry.watching.clear(); entry.cards.clear() }
      sources.length = 0
      for (const [key, stream] of [...streams]) { streams.delete(key); stopStream(key, stream.stop) }
      containers.clear(); lastFrames.clear(); gesture = null
      store.setState({ ...store.getState(), visible: false, cards: [], indicators: new Set(), gesture: null, unseen: null })
    },
  }
}

function parseSessions(value: unknown): Record<string, AgentViewSessionMode> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Record<string, AgentViewSessionMode> = {}
  for (const [id, mode] of Object.entries(value)) if (mode === 'shown' || mode === 'hidden') result[id] = mode
  return result
}
