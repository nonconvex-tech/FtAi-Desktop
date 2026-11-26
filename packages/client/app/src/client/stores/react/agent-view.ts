import { createStore, type StoreApi } from 'zustand/vanilla'
import type { PersistenceService } from '@/types/persistence'
import { AGENT_VIEW_CORNERS, AGENT_VIEW_DEFAULT_CORNER, AGENT_VIEW_DEFAULT_WIDTH, clampAgentViewWidth, type AgentViewCorner } from '@/lib/agent-view/agent-view-geometry'
import { AGENT_VIEW_DONE_LINGER_MS, AGENT_VIEW_KEYS, AGENT_VIEW_STACK_LIMIT, type AgentViewCard, type AgentViewSessionMode, type AgentViewSource } from '@/lib/agent-view/agent-view-source'
import { logger } from '@/lib/logger'

/** 一次拖动（松手给吸附到的角）或调大小（松手给宽度）。 */
export interface AgentViewGesture<T> {
  /** 松手：只有这时才写偏好。这次手势已被核心结束（卡片退场、切了对话）或已经松过手时什么都不做。 */
  release(value: T): Promise<void>
  /** 中途放弃（Esc、组件卸载）：结束，不写偏好。 */
  cancel(): void
}

/** 画中画要显示的一张卡片：`key` 跨画面源唯一（不同画面源的卡片 id 可能相同），组件按它挂容器。 */
export interface AgentViewEntry {
  key: string
  card: AgentViewCard
}

export interface AgentViewState {
  /** 偏好已读完。 */
  ready: boolean
  /** 「总是隐藏画中画」。 */
  alwaysHide: boolean
  /** 按对话记的显示或隐藏。 */
  sessions: Readonly<Record<string, AgentViewSessionMode>>
  /** 停的角。 */
  corner: AgentViewCorner
  /** 卡片的长边（横版是宽、竖版是高），已夹进 240～400。沿用 width 这个名字，与偏好键 `agentView.width` 一致。 */
  width: number
  /** 当前对话是否收成胶囊。收起状态按对话分、只在内存里，不记进偏好；这个对话下一轮开始时重新展开。 */
  collapsed: boolean
  /** 正在进行的手势；核心结束它（卡片退场、切了对话）时回到 null，组件据此停止跟手。 */
  gesture: 'drag' | 'resize' | null
  /** 画中画此刻是否出现（展开或胶囊）：当前对话有未退场、没被压掉的卡片，并且显示条件成立。 */
  visible: boolean
  /** 当前对话要显示的卡片：最近操作的在前，最多 3 张，已退场的、被压掉的不在其中。不出现时为空。 */
  cards: readonly AgentViewEntry[]
  /** 对话顶栏要出现「操控中」图标的对话：这个对话有卡片，并且画中画被隐藏。 */
  indicators: ReadonlySet<string>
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
  /** 组件为一张卡片提供画面容器，返回撤销函数；核心按显示条件对卡片调用 `mount` 或停止取流。 */
  attach(key: string, container: HTMLElement): () => void
  /** 点「收起」：当前对话缩成胶囊，停止取流。 */
  collapse(): void
  /** 点胶囊：当前对话原地展开，恢复取流。 */
  expand(): void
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
  /** 拖动松手后吸附到的角。 */
  setCorner(corner: AgentViewCorner): Promise<void>
  /** 拖调大小手柄调的长边，夹进 240～400 后记下。 */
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

  const store = createStore<AgentViewState>(() => ({
    ready: false, alwaysHide: false, sessions: {}, corner: AGENT_VIEW_DEFAULT_CORNER, width: AGENT_VIEW_DEFAULT_WIDTH,
    collapsed: false, gesture: null, visible: false, cards: [], indicators: new Set(),
  }))
  const sources: SourceEntry[] = []
  let nextSource = 0
  let current: string | null = null
  let running: ReadonlySet<string> = new Set()
  let ready = false, disposed = false
  let alwaysHide = false, corner: AgentViewCorner = AGENT_VIEW_DEFAULT_CORNER, width = AGENT_VIEW_DEFAULT_WIDTH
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
  /** 组件给的画面容器，以及正在取流的卡片（`stop` 只调一次）。 */
  const containers = new Map<string, HTMLElement>()
  const streams = new Map<string, { container: HTMLElement; stop: () => void }>()
  let gesture: Gesture | null = null
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  let connecting: Promise<void> | undefined

  const live = (key: string, card: AgentViewCard, now: number) => !card.done || now - (doneAt.get(key) ?? now) < AGENT_VIEW_DONE_LINGER_MS
  const hiddenFor = (sessionId: string) => alwaysHide || sessions[sessionId] === 'hidden'

  /** 一个对话此刻还在的卡片（已退场的不算），跨画面源合在一起；`all` 为真时连被压掉的也算。 */
  function liveEntries(sessionId: string, now: number, all: boolean): AgentViewEntry[] {
    const entries: AgentViewEntry[] = []
    for (const entry of sources) for (const card of entry.cards.get(sessionId) ?? []) {
      const key = `${entry.prefix}:${card.id}`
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
      if (active && !hadActive.get(sessionId)) collapsed.delete(sessionId)
      hadActive.set(sessionId, active)
      // 照 Codex：对话第一次有卡片时记下默认值，全局开关开着就记成隐藏；已有记录的不改。偏好读完之前不记，否则会按错的开关记。
      if (ready && cards.length && !(sessionId in sessions) && !replaced.has(sessionId)) { sessions = { ...sessions, [sessionId]: alwaysHide ? 'hidden' : 'shown' }; recorded = true }
    }
    if (recorded) void persist(AGENT_VIEW_KEYS.sessions, sessions)

    const indicators = new Set<string>()
    // 被压掉的卡片不算隐藏：只剩被压掉的卡片时顶栏不出现「操控中」。
    if (ready) for (const sessionId of tracked) if (hiddenFor(sessionId) && liveEntries(sessionId, now, false).length) indicators.add(sessionId)
    const shown = ready && current !== null && !hiddenFor(current)
    const cards = shown ? liveEntries(current!, now, false).sort((a, b) => b.card.activeAt - a.card.activeAt).slice(0, AGENT_VIEW_STACK_LIMIT) : []
    const visible = cards.length > 0
    // 整个画中画不再显示时直接结束拖动（不写偏好）；叠着几张、其中一张退场时画中画还在，不打断。
    if (!visible && gesture) gesture = null
    commit({
      ready, alwaysHide, sessions, corner, width, collapsed: current !== null && collapsed.has(current),
      gesture: gesture?.kind ?? null, visible, cards, indicators,
    })
    reconcileStreams()
    scheduleExpiry(now)
  }

  function onCards(entry: SourceEntry, sessionId: string, cards: readonly AgentViewCard[]) {
    if (disposed || !entry.watching.has(sessionId) || !sources.includes(entry)) return
    entry.cards.set(sessionId, cards)
    const now = Date.now()
    for (const card of cards) {
      const key = `${entry.prefix}:${card.id}`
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
      && previous.cards.length === next.cards.length && previous.cards.every((entry, index) => entry.key === next.cards[index]!.key && entry.card === next.cards[index]!.card)
      && previous.indicators.size === next.indicators.size && [...next.indicators].every(id => previous.indicators.has(id))
    if (!same) store.setState(next, true)
  }

  /**
   * 取流只在画中画展开、并且这个对话正显示着时进行：收起、隐藏、切走、被压掉、超出叠放上限都停。
   * 叠着几张时只有最前那张取流：后面的只露出上沿，只显示底色；轮到最前时再取，离开最前就停。
   * 组件收起时仍为卡片挂着容器，所以停不停由这里决定，不靠组件卸载。卡片对象每次推送都会换新，
   * 但 key 不变就不重启取流（光标、宽高比、图标变化不能让画面闪一下）。
   */
  function reconcileStreams() {
    // 只在 update 的 step 里调用（受重入保护）；dispose 之后 update 不再运行，这里不会被调到。
    const state = store.getState()
    const wanted = new Map<string, AgentViewCard>()
    const front = state.cards[0]
    if (!disposed && state.visible && !state.collapsed && front && containers.has(front.key)) wanted.set(front.key, front.card)
    for (const [key, stream] of [...streams]) if (!wanted.has(key) || containers.get(key) !== stream.container) { streams.delete(key); stopStream(key, stream.stop) }
    for (const [key, card] of wanted) if (!streams.has(key)) {
      const container = containers.get(key)!
      try { streams.set(key, { container, stop: card.mount(container) }) } catch (error) { logger.warn('[react:agent-view] mount failed', { key, error }) }
    }
  }
  function stopStream(key: string, stop: () => void) {
    try { stop() } catch (error) { logger.warn('[react:agent-view] stop failed', { key, error }) }
  }

  /** 只留一个计时器，定在最近一张卡片退场的时刻；到点重算一遍，过了 30 秒的卡片就不再列出。 */
  function scheduleExpiry(now: number) {
    clearTimeout(expiryTimer); expiryTimer = undefined
    let next = Infinity
    for (const at of doneAt.values()) { const due = at + AGENT_VIEW_DONE_LINGER_MS; if (due > now && due < next) next = due }
    if (Number.isFinite(next) && !disposed) expiryTimer = setTimeout(update, next - now)
  }

  function beginGesture<T>(kind: Gesture['kind'], apply: (value: T) => Promise<void>): AgentViewGesture<T> {
    const token = {}
    // 新手势顶掉旧的；画中画没出现时不开始，返回的手势松手什么都不做。
    gesture = store.getState().visible ? { kind, token } : null
    update()
    const mine = () => gesture?.token === token
    return {
      async release(value) { if (!mine()) return; gesture = null; update(); await apply(value) },
      cancel() { if (mine()) { gesture = null; update() } },
    }
  }

  async function setCorner(value: AgentViewCorner) {
    if (!AGENT_VIEW_CORNERS.includes(value)) return
    corner = value; update(); await persist(AGENT_VIEW_KEYS.corner, value)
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
          const [hide, modes, savedCorner, savedWidth] = await Promise.all([
            persistence.get<unknown>(AGENT_VIEW_KEYS.alwaysHide, false), persistence.get<unknown>(AGENT_VIEW_KEYS.sessions, {}),
            persistence.get<unknown>(AGENT_VIEW_KEYS.corner, AGENT_VIEW_DEFAULT_CORNER), persistence.get<unknown>(AGENT_VIEW_KEYS.width, AGENT_VIEW_DEFAULT_WIDTH),
          ])
          // 偏好可能被旧版本或手工改坏：认不出的值回默认，越界长边夹进范围，不认识的对话记录丢掉。
          // 旧版本记的是宽度 240～640，超过 400 的按 400 显示，但这里不写回：用户下次调大小松手时才写入新值。
          alwaysHide = hide === true
          sessions = parseSessions(modes)
          corner = AGENT_VIEW_CORNERS.includes(savedCorner as AgentViewCorner) ? savedCorner as AgentViewCorner : AGENT_VIEW_DEFAULT_CORNER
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
        for (const key of [...doneAt.keys()]) if (key.startsWith(`${entry.prefix}:`)) doneAt.delete(key)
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
      // 收起状态与新一轮的判断一起跟过去（都只在内存里）。
      if (collapsed.delete(oldId)) collapsed.add(newId)
      if (hadActive.has(oldId)) { hadActive.set(newId, hadActive.get(oldId)!); hadActive.delete(oldId) }
      if (!(oldId in sessions)) { update(); return }
      // 新 id 已有记录时以旧会话的为准：接替只是换了 id，用户对这个对话的选择不能丢。
      const { [oldId]: mode, ...rest } = sessions
      sessions = { ...rest, [newId]: mode! }
      update(); await persist(AGENT_VIEW_KEYS.sessions, sessions)
    },
    attach(key, container) {
      // 走 update 而不直接 mount：画面源 mount 时可能同步推一次新卡片（落点变了，宽高比跟着变），
      // 推送又会触发重算；只有在 update 的重入保护里取流，才不会对同一张卡片 mount 两次。
      containers.set(key, container); update()
      return () => { if (containers.get(key) !== container) return; containers.delete(key); update() }
    },
    collapse() { if (current) { collapsed.add(current); update() } },
    expand() { if (current) { collapsed.delete(current); update() } },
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
      containers.clear(); gesture = null
      store.setState({ ...store.getState(), visible: false, cards: [], indicators: new Set(), gesture: null })
    },
  }
}

function parseSessions(value: unknown): Record<string, AgentViewSessionMode> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const result: Record<string, AgentViewSessionMode> = {}
  for (const [id, mode] of Object.entries(value)) if (mode === 'shown' || mode === 'hidden') result[id] = mode
  return result
}
