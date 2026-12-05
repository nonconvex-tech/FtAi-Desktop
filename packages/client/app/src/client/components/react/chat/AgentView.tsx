import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { useStore } from 'zustand'
import { IconArrowsDiagonalMinimize2, IconCheck, IconEyeOff, IconWorld } from '@tabler/icons-react'
import { AGENT_CURSOR_STYLE } from '@shared/browser/agent/agent-overlay-style'
import { agentViewRect, agentViewSize, agentViewStackShift, clampAgentViewWidth, fittingAgentViewCorner, nearestAgentViewCorner, resolveAgentViewAspect, type AgentViewCorner, type AgentViewRect } from '@/lib/agent-view/agent-view-geometry'
import { AGENT_VIEW_FLY_MS, agentViewFlyEasing } from '@/lib/agent-view/agent-view-motion'
import { AGENT_VIEW_CAPSULE_ICONS, type AgentViewCard } from '@/lib/agent-view/agent-view-source'
import type { AgentViewEntry, AgentViewGesture, ReactAgentView } from '@/stores/react/agent-view'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import { cn } from '@ftai/design-system'
import { IconButton } from '@ftai/design-system'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/DropdownMenu'

/** 按下后移动超过这么多像素才算拖动或调大小，否则松手算点卡片（无依据，常见的拖动阈值）。 */
const DRAG_THRESHOLD_PX = 4
/**
 * 卡片显示宽度小于它时，悬停控件改成紧凑形态：域名只留给读屏（sr-only），两个按钮缩成 20px。
 * 无依据：拖动范围 240～400 里默认 272 与最小 240 都算窄，长边调到 320 以上才显示域名。
 */
const COMPACT_CONTROLS_BELOW_PX = 320
/**
 * 要避开的东西：输入框卡片、占着输入框位置的其他底部卡片（标 `data-agent-view-avoid`，如外部应用只读会话的提示条与它换出的审批卡），
 * 以及停在对话区右上角的「来源」摘要卡。提示条不标 `data-composer`：那个标记还被批注编辑器、输入框工具栏的焦点逻辑当作「输入框」用。
 */
const AVOID_SELECTOR = '[data-composer], [data-agent-view-avoid], aside.chat-summary-card'

interface Geometry { area: AgentViewRect; avoid: AgentViewRect[] }

/**
 * 画中画浮层（UI-STYLE-GUIDE「画中画（agentView）」）。显示谁、何时取流、退场、收起与隐藏都由核心决定，
 * 这里只读核心状态、发操作，并为每张卡片给一个画面层（`attach`）；挂不挂画面由核心定（只有最前那张取流），画面由画面源自己挂。
 *
 * 没画面的卡片不画（`AgentViewEntry.hasPicture`）：它的容器照样挂在原处、只是看不见，
 * 最前那张靠它接着取流，画出第一帧时原地显示，不重新取流。一张有画面的都没有时整个小窗看不见，收起成胶囊时照常显示胶囊。
 */
export function AgentViewOverlay({ view, area, sessionId, hidden: hiddenByHost = false }: { view: ReactAgentView; area: RefObject<HTMLElement | null>; sessionId: string; hidden?: boolean }) {
  const state = useStore(view.store)
  const shell = useOptionalShell()
  // 设置页盖住或切离首页聊天视图时不渲染：撤掉容器，核心随之停流，被控标签退回视口外；回到对话后重新挂容器、重新取流。
  const shellHidden = useSyncExternalStore(shell?.store.subscribe ?? noSubscription, () => {
    const s = shell?.store.getState()
    return !!s && (s.settingsOpen || s.coreView !== 'chat')
  })
  const featureViewOpen = useSyncExternalStore(shell?.features.store.subscribe ?? noSubscription, () => !!shell?.features.store.getState().view)
  // 右栏「完整视图」盖住对话时同样不渲染：主列这时只是 invisible 与 inert、没有卸载，
  // 对话区照常有尺寸，不判断的话会在看不见的地方继续取流。判据与 PanelWorkspace 的 mainCovered 一致。
  const mainCovered = useSyncExternalStore(shell?.panels.store.subscribe ?? noSubscription, () => {
    if (!shell) return false
    const panels = shell.panels.store.getState()
    return panels.available && shell.panels.current().open && panels.fullView && !panels.mainViewActive
  })
  const hidden = hiddenByHost || shellHidden || featureViewOpen || mainCovered
  const { geometry, measure } = useAreaGeometry(area, state.visible && !hidden, sessionId)
  // 卡片、收起、手势变化时重量一次：输入框与摘要卡的位置可能在没有尺寸变化时就变了（ResizeObserver 看不到）。
  useLayoutEffect(() => { measure() }, [state, measure])
  // 停在哪个角：停的角放不下（例如「来源」摘要卡被内容撑满了右侧整列）就换到放得下的角，空间回来时落回停的角
  // （原来是不显示）。四个角都放不下时不显示（null）：容器撤掉、核心随之停流，
  // 并报给核心，看不见满 1 秒时顶栏出「操控中」。叠着几张时整叠一起算；收起成胶囊时按一张卡片算：
  // 胶囊只占最前那张的位置，放不放得下不随叠着几张变。后面没画面的卡片不画、不算层数；最前那张不管有没有画面
  // 都算一层，按它的宽高比算：它正在等第一帧，算进去才不会「出了画面就放不下、撤掉又放得下」来回取流。
  const placed = hidden || !state.visible || !geometry || !state.cards.length ? undefined : fittingAgentViewCorner({
    area: geometry.area, corner: state.corner, width: state.width, aspect: state.cards[0]!.card.aspect, avoid: geometry.avoid,
    behind: state.collapsed ? [] : state.cards.slice(1).filter(entry => entry.hasPicture).map(entry => entry.card.aspect),
  })
  const stranded = placed === null
  useLayoutEffect(() => {
    if (!stranded) return
    view.setStranded(sessionId, true)
    return () => view.setStranded(sessionId, false)
  }, [view, sessionId, stranded])
  if (!placed || !geometry) return null
  return <div className="agent-view-layer">
    {state.collapsed
      ? <Capsule view={view} cards={state.cards} corner={placed} width={state.width} geometry={geometry} />
      : <Stack view={view} sessionId={sessionId} cards={state.cards} corner={placed} width={state.width} gesture={state.gesture} geometry={geometry} measure={measure} />}
  </div>
}
const noSubscription = () => () => {}

/**
 * 量对话区与要避开的元素（对话区内的局部坐标）；工作区被隐藏（宽高为 0）时保留上一次的值。
 * `measure` 立刻重量并返回最新几何，手势开始与松手时也调它，免得按过时的输入框位置吸附、算放不放得下。
 *
 * 什么时候重量：
 * - 对话区、要避开的元素尺寸变化（ResizeObserver），窗口 resize；
 * - 要避开的元素插进或移出对话区（MutationObserver）。窄屏点开的来源卡片是新插进来、浮在对话上的，
 *   不改变任何已观察元素的尺寸，没有这一条就一直按旧位置停着、把它整个盖住。
 *   只认增删的节点本身是、或里面含有要避开的元素：流式输出的文字、段落也在对话区里增删，但不重量。
 */
function useAreaGeometry(area: RefObject<HTMLElement | null>, active: boolean, sessionId: string) {
  const [geometry, setGeometry] = useState<Geometry | null>(null)
  const latest = useRef<Geometry | null>(null)
  const measure = useCallback((): Geometry | null => {
    const node = area.current
    if (!node || !active) return latest.current
    const box = node.getBoundingClientRect()
    if (box.width <= 0 || box.height <= 0) return latest.current
    // 只避开元素本身（取实际宽度，不取整行）：宽对话区里下方的角可以贴在输入框卡片旁边。
    const avoid: AgentViewRect[] = []
    for (const element of node.querySelectorAll<HTMLElement>(AVOID_SELECTOR)) {
      const rect = element.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) avoid.push({ left: rect.left - box.left, top: rect.top - box.top, width: rect.width, height: rect.height })
    }
    const next: Geometry = { area: { left: 0, top: 0, width: box.width, height: box.height }, avoid }
    const previous = latest.current
    if (previous && sameRect(previous.area, next.area) && previous.avoid.length === next.avoid.length && previous.avoid.every((rect, index) => sameRect(rect, next.avoid[index]!))) return previous
    latest.current = next; setGeometry(next)
    return next
  }, [area, active])
  useLayoutEffect(() => {
    const node = area.current
    if (!node || !active) return
    measure()
    const observer = new ResizeObserver(() => { measure() })
    /** 登记对话区与此刻在场的要避开的元素。新插进来的元素也要登记上：来源卡片的区块都空时是 0 尺寸，内容晚到才变得可见。 */
    const observeAll = () => {
      observer.disconnect()
      observer.observe(node)
      for (const element of node.querySelectorAll(AVOID_SELECTOR)) observer.observe(element)
    }
    observeAll()
    const touchesAvoided = (nodes: NodeList) => [...nodes].some(changed => changed instanceof Element && (changed.matches(AVOID_SELECTOR) || changed.querySelector(AVOID_SELECTOR) !== null))
    const mutations = new MutationObserver(records => {
      if (!records.some(record => touchesAvoided(record.addedNodes) || touchesAvoided(record.removedNodes))) return
      observeAll(); measure()
    })
    mutations.observe(node, { childList: true, subtree: true })
    const onResize = () => { measure() }
    window.addEventListener('resize', onResize)
    return () => { observer.disconnect(); mutations.disconnect(); window.removeEventListener('resize', onResize) }
  }, [area, active, sessionId, measure])
  return { geometry, measure }
}
const sameRect = (a: AgentViewRect, b: AgentViewRect) => a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height

const FLY_EASING = agentViewFlyEasing()

/**
 * 叠放换序时卡片「飞」的动画（照 Codex 实测，曲线见 `agent-view-motion.ts`）：被点的卡片、或 agent 又操作而回到
 * 最前的那张，当场排到最上层（`z-index` 不过渡），从原来的槽位沿叠放的斜线直线飞到最前；原来在它前面的卡片同时各退一层，
 * 同一条曲线，大小、透明度不变。两路（内置浏览器、电脑操控）共用。
 *
 * 用 Web Animations 播 FLIP：换序渲染之后，从旧层的位移播到新层的位移。不靠 CSS transition，因为 React 换序时会在 DOM 里
 * 挪动节点，挪动过的节点不触发 transition。只在纯换序（卡片集合没变、只是次序变了）时播：新卡片出现、卡片退场的样子不变。
 * 系统开了「减少动态效果」时不播，直接换位置。返回给卡片登记自己节点用的表。
 *
 * 上一段还没播完又换序：先读卡片此刻的变换当起点，再取消上一段，从当前位置接着飞到新层，
 * 不从旧槽位起跳。顺序不能反：取消之后读到的是新层的静止位置（渲染已经换了层）。只取消这里播的那段，不碰别的动画。
 */
function useFlyOnReorder(cards: readonly AgentViewEntry[], corner: AgentViewCorner): Map<string, HTMLElement> {
  const nodes = useRef(new Map<string, HTMLElement>()).current
  const previous = useRef<readonly string[] | null>(null)
  /** 每张卡片这里播着的那段「飞」：再换序时据此判断还在不在播、取消它。 */
  const flights = useRef(new Map<string, Animation>()).current
  useLayoutEffect(() => {
    const order = cards.map(entry => entry.key)
    const before = previous.current
    previous.current = order
    // 退场的卡片不再需要记着它的那段动画。
    for (const key of [...flights.keys()]) if (!order.includes(key)) flights.delete(key)
    if (!before || before.length !== order.length || before.every((key, index) => key === order[index])) return
    if (!order.every(key => before.includes(key)) || prefersReducedMotion()) return
    for (const [depth, key] of order.entries()) {
      const from = before.indexOf(key)
      const node = nodes.get(key)
      if (from === depth || typeof node?.animate !== 'function') continue
      const end = agentViewStackShift(corner, depth)
      const slot = agentViewStackShift(corner, from)
      let start = `translate(${slot.x}px, ${slot.y}px)`
      const flying = flights.get(key)
      flights.delete(key)
      if (flying && flying.playState !== 'finished' && flying.playState !== 'idle') {
        // 还在飞：此刻算出来的变换就是它正在动画里的位置（量不到时退回旧槽位），读完再取消。
        const current = getComputedStyle(node).transform
        if (current && current !== 'none') start = current
        flying.cancel()
      }
      try {
        flights.set(key, node.animate(
          [{ transform: start }, { transform: `translate(${end.x}px, ${end.y}px)` }],
          { duration: AGENT_VIEW_FLY_MS, easing: FLY_EASING },
        ))
      } catch {
        // 动画只是观感：播不了（例如不认 `linear()` 缓动）就直接换位置，与「减少动态效果」时一样。
      }
    }
  }, [cards, corner, nodes, flights])
  return nodes
}
const prefersReducedMotion = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** 离停靠角最远的那个角：只有这里的手柄能在小窗保持贴角的同时跟着指针走。 */
function freeCorner(corner: AgentViewCorner): AgentViewCorner {
  return ({ 'top-left': 'bottom-right', 'top-right': 'bottom-left', 'bottom-left': 'top-right', 'bottom-right': 'top-left' } as const)[corner]
}

/** 拖动中的位移，或调大小中的长边（与核心的 width 同义：横版是宽、竖版是高）。 */
type Motion = { kind: 'drag'; dx: number; dy: number } | { kind: 'resize'; long: number }
/**
 * 一次指针操作。按在卡片上是 press、按在手柄上是 resize-press，移动过阈值才变成 drag / resize 并向核心开始手势；
 * 只按下松开算点卡片（最前那张切窗口，后面的挪到最前）。
 * 外层捕获指针后，点击事件落在外层而不是卡片上，所以点卡片在松手时这里处理，卡片自己的 onClick 只接键盘激活。
 */
type Pointer = { id: number; x: number; y: number; kind: 'press' | 'drag' | 'resize-press' | 'resize'; card?: string; startLong: number; drag?: AgentViewGesture<AgentViewCorner>; resize?: AgentViewGesture<number> }

function Stack({ view, sessionId, cards, corner, width, gesture, geometry, measure }: { view: ReactAgentView; sessionId: string; cards: readonly AgentViewEntry[]; corner: AgentViewCorner; width: number; gesture: 'drag' | 'resize' | null; geometry: Geometry; measure: () => Geometry | null }) {
  const { t } = useCoreMessages()
  // 盒子的宽高比跟最前那张走，有没有画面都一样：它出画面时盒子不变形，取流的长边也不变，画面源不用重开。
  const front = cards[0]!.card
  /** 画出来的卡片（有画面的），按叠放顺序；看得见的最上面一张 `top` 在最前的位置，点它算点最前那张。 */
  const shown = cards.filter(entry => entry.hasPicture)
  const top = shown[0]
  const [motion, setMotion] = useState<Motion | null>(null)
  const [menuOpen, setMenuOpen] = useState(false), [hideTip, setHideTip] = useState(false)
  /** 指针悬停的那张卡片（选中态，照 Codex）。 */
  const [selected, setSelected] = useState<string | null>(null)
  const pointer = useRef<Pointer | null>(null)
  const shownLong = motion?.kind === 'resize' ? motion.long : width
  const base = agentViewRect({ area: geometry.area, corner, width: shownLong, aspect: front.aspect, avoid: geometry.avoid, behind: shown.slice(1).map(entry => entry.card.aspect) })
  // 拖动中最前那张卡片始终留在对话区里（贴着边界算，不留停靠时的边距）：拖出去会盖住侧栏和标题栏。
  const rect = motion?.kind === 'drag' ? {
    ...base,
    left: clamp(base.left + motion.dx, geometry.area.left, geometry.area.left + geometry.area.width - base.width),
    top: clamp(base.top + motion.dy, geometry.area.top, geometry.area.top + geometry.area.height - base.height),
  } : base
  // 核心结束了手势（画中画整个不再显示时它会把 gesture 置回 null）：立刻停止跟手，回到吸附位置。
  useEffect(() => {
    const kind = pointer.current?.kind
    if (gesture !== null || (kind !== 'drag' && kind !== 'resize')) return
    pointer.current = null; setMotion(null)
  }, [gesture])
  // 依赖用布尔值：拖动中每次 pointermove 都会生成新的 motion，按对象依赖会反复卸下、重挂监听。
  // cancel 只用 ref 与 setMotion，闭包里的旧引用照样可用。
  const moving = motion !== null
  useEffect(() => {
    if (!moving) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') cancel() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [moving])
  useEffect(() => () => { pointer.current?.drag?.cancel(); pointer.current?.resize?.cancel() }, [])

  /**
   * 只处理落在小窗自己 DOM 里的指针事件。「隐藏」菜单渲染在 portal 里，DOM 上不在小窗内，
   * 但 React 的合成事件仍会沿组件树冒泡到这里；不挡掉的话，点菜单项会被当成「点卡片」：小窗捕获指针、
   * 菜单项收不到松手（选不中），松手后还会跳到被控标签（验收 11-13）。
   */
  const own = (event: ReactPointerEvent<HTMLElement>) => event.currentTarget.contains(event.target as Node)
  const start = (event: ReactPointerEvent<HTMLElement>, kind: 'press' | 'resize-press') => {
    if (event.button !== 0 || !own(event)) return
    const key = (event.target as Element).closest<HTMLElement>('[data-agent-view-card]')?.dataset.agentViewCard
    pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY, kind, startLong: width, card: key }
    if (kind === 'resize-press') event.stopPropagation()
    measure()
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const move = (event: ReactPointerEvent<HTMLElement>) => {
    const current = pointer.current
    if (!current || current.id !== event.pointerId) return
    // 没有按键还在移动：松手没送到这里（被别的东西截走了）。直接放弃，免得之后的移动一直在拖。
    if (event.buttons === 0) { cancel(); return }
    const dx = event.clientX - current.x, dy = event.clientY - current.y
    if ((current.kind === 'press' || current.kind === 'resize-press') && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
      if (current.kind === 'press') { current.kind = 'drag'; current.drag = view.beginDrag() }
      else { current.kind = 'resize'; current.resize = view.beginResize() }
    }
    if (current.kind === 'drag') setMotion({ kind: 'drag', dx, dy })
    else if (current.kind === 'resize') {
      // 手柄在离停靠角最远的角，往外拖变大。卡片按比例缩放：水平、竖直两个位移各自按宽高比换算成长边的变化，
      // 取动得多的那个加到长边上。横版长边是宽：水平位移照用，竖直位移乘宽高比；
      // 竖版长边是高：竖直位移照用，水平位移除以宽高比。
      const handle = freeCorner(corner), ratio = resolveAgentViewAspect(front.aspect)
      const horizontal = (handle.endsWith('right') ? dx : -dx) / Math.min(ratio, 1)
      const vertical = (handle.startsWith('bottom') ? dy : -dy) * Math.max(ratio, 1)
      setMotion({ kind: 'resize', long: clampAgentViewWidth(current.startLong + (Math.abs(horizontal) >= Math.abs(vertical) ? horizontal : vertical)) })
    }
  }
  const end = (event: ReactPointerEvent<HTMLElement>) => {
    const current = pointer.current
    if (!current || current.id !== event.pointerId) return
    pointer.current = null
    if (current.kind === 'press') {
      // 只按下松开：点卡片。最前那张切到被控的窗口或标签，后面的挪到最前（照 Codex）。
      // 最前那张没画面时，看得见的最上面一张算最前：点它切到它自己的窗口或标签，不调换叠放。
      const key = current.card ?? top?.key
      if (top && key === top.key) top.card.focus()
      else if (key) view.bringToFront(key)
    } else if (current.kind === 'drag') {
      // 松手时重量一次，按最新的对话区吸附。
      const fresh = measure() ?? geometry
      void current.drag?.release(nearestAgentViewCorner(rect, fresh.area, corner))
    } else if (current.kind === 'resize') void current.resize?.release(shownLong)
    setMotion(null)
  }
  const cancel = () => { pointer.current?.drag?.cancel(); pointer.current?.resize?.cancel(); pointer.current = null; setMotion(null) }
  // 窄卡片上域名胶囊和按钮会挡住画面上沿一大块（复验 11-13）：只留图标，按钮缩小。可访问名称不变。
  const compact = rect.width < COMPACT_CONTROLS_BELOW_PX
  const controlButton = cn('rounded-full', compact && 'size-5 [&_svg]:size-3')
  // 后面每一张往对话区里面错开的一步（停右上角：往左、往下），交给样式按层数乘。
  const step = agentViewStackShift(corner, 1)
  // 每张卡片按自己的宽高比、长边与最前那张相同（照 Codex 26.1117 实测）；最前那张就是小窗本身的大小。
  // 卡片贴着停靠的角对齐（样式按 data-corner），错开交给上面的一步，所以换序时只变位置不变大小。
  const long = Math.max(rect.width, rect.height)
  const sizeOf = (entry: AgentViewEntry) => entry === cards[0] ? { width: rect.width, height: rect.height } : agentViewSize(long, entry.card.aspect)
  const nodes = useFlyOnReorder(shown, corner)

  // 一张有画面的都没有：整个小窗看不见、读屏读不到、不接指针（样式 `[data-hidden]`），容器留着让最前那张接着取流。
  return <div role="group" aria-label={t('chat.agentView.title')} className={cn('agent-view', motion ? 'is-dragging' : 'is-settling')}
    {...(top ? {} : { 'data-hidden': '', 'aria-hidden': true })}
    data-gesture={motion?.kind} data-corner={corner} data-resize-corner={freeCorner(corner)}
    style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height, '--agent-view-stack-x': `${step.x}px`, '--agent-view-stack-y': `${step.y}px` } as CSSProperties}
    onPointerDown={event => { if (!(event.target as Element).closest('[data-agent-view-control]')) start(event, 'press') }}
    onPointerMove={move} onPointerUp={end} onPointerCancel={cancel} onLostPointerCapture={event => { if (pointer.current?.id === event.pointerId) cancel() }}
    onPointerLeave={() => setSelected(null)}>
    {cards.map((entry, index) => <CardView key={entry.key} view={view} entry={entry} layer={shown.indexOf(entry)} count={shown.length} live={index === 0} size={sizeOf(entry)} nodes={nodes}
      selected={selected === entry.key} onHover={hovered => setSelected(value => hovered ? entry.key : value === entry.key ? null : value)} />)}
    <div className="agent-view-controls" data-agent-view-control {...(menuOpen ? { 'data-open': '' } : {})} {...(compact ? { 'data-compact': '' } : {})}>
      <span className={compact ? 'sr-only' : 'popover-card min-w-0 truncate rounded-full px-2 py-0.5 text-2xs text-popover-foreground'}>{top?.card.label}</span>
      <span className="ms-auto inline-flex shrink-0 items-center gap-0.5 popover-card rounded-full p-0.5">
        <Tooltip>
          <TooltipTrigger asChild><IconButton variant="ghost" size="xs" className={controlButton} label={t('chat.agentView.collapse')} onClick={() => view.collapse()} icon={<IconArrowsDiagonalMinimize2 />} /></TooltipTrigger>
          <TooltipContent side="bottom">{t('chat.agentView.collapse')}</TooltipContent>
        </Tooltip>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          {/* 菜单开着时不弹 tooltip，免得盖住菜单（同 ProjectPicker）。 */}
          <Tooltip open={hideTip && !menuOpen} onOpenChange={setHideTip}>
            <TooltipTrigger asChild><DropdownMenuTrigger asChild><IconButton variant="ghost" size="xs" className={controlButton} label={t('chat.agentView.hide')} icon={<IconEyeOff />} /></DropdownMenuTrigger></TooltipTrigger>
            <TooltipContent side="bottom">{t('chat.agentView.hide')}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => { void view.hideSession(sessionId) }}>{t('chat.agentView.hideSession')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => { void view.hideAllRunning() }}>{t('chat.agentView.hideAllRunning')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </div>
    {/* 手柄在离停靠角最远的角；它捕获指针后，移动与松手冒泡到外层统一处理。 */}
    <div className="agent-view-resize" data-agent-view-control data-corner={freeCorner(corner)} aria-hidden="true" onPointerDown={event => start(event, 'resize-press')} />
  </div>
}
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max))

/**
 * 一张卡片：画面层交给核心（核心决定何时挂画面），其上叠完成效果与虚拟光标。
 *
 * `layer` 是它在画出来的卡片里排第几（0 是看得见的最上面一张）；没画面时为 -1：不画、不占层数，容器留在原处继续给核心用
 * 。虚拟光标只画在 `live`（叠放里真正的最前那张、正在取流的）上：它没画面时光标跟着它一起看不见，
 * 不画到别的卡片停住的画面上。
 *
 * 点卡片（照 Codex）：看得见的最上面一张切到被控的窗口或标签（`focus`）；后面的卡片挪到最前、开始取流，不切窗口。
 * 指针点击由外层在松手时处理（要和拖动区分开，见 `Pointer`）；这里只接键盘：卡片里铺满的按钮被激活时点击冒泡上来，
 * `detail` 为 0。指针点击的 `detail` 不为 0，不在这里重复处理。
 */
function CardView({ view, entry, layer, count, live, size, nodes, selected, onHover }: { view: ReactAgentView; entry: AgentViewEntry; layer: number; count: number; live: boolean; size: { width: number; height: number }; nodes: Map<string, HTMLElement>; selected: boolean; onHover: (hovered: boolean) => void }) {
  const { t } = useCoreMessages()
  const frame = useRef<HTMLDivElement>(null)
  const { card, key } = entry
  useLayoutEffect(() => {
    const node = frame.current
    return node ? view.attach(key, node) : undefined
  }, [view, key])
  const hidden = layer < 0, top = layer === 0
  return <div ref={node => { if (node) nodes.set(key, node); else nodes.delete(key) }} className="agent-view-card" data-agent-view-card={key}
    {...(layer > 0 ? { 'data-depth': '' } : {})} {...(selected && !hidden ? { 'data-selected': '' } : {})}
    {...(hidden ? { 'data-hidden': '', 'aria-hidden': true } : {})}
    style={{ zIndex: hidden ? 0 : count - layer, width: size.width, height: size.height, '--agent-view-depth': Math.max(0, layer) } as CSSProperties}
    onPointerEnter={() => onHover(true)} onPointerLeave={() => onHover(false)}
    onClick={event => { if (event.detail !== 0 || hidden) return; if (top) card.focus(); else view.bringToFront(key) }}>
    {/* 画面层：核心在里面放交给画面源的容器，后面的卡片在容器上面盖着核心留下的最后一帧；React 不管它的子节点。 */}
    <div ref={frame} className="agent-view-frame" />
    {card.done && <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/70">
      <span className="relative inline-flex">
        <SiteIcon icon={card.icon} className="size-8 rounded-full" />
        <span className="absolute -right-1 -bottom-1 inline-flex size-4 items-center justify-center rounded-full bg-success text-primary-foreground"><IconCheck className="size-3" stroke={3} /></span>
      </span>
      <span className="sr-only">{t('chat.agentView.done')}</span>
    </div>}
    {live && <Cursor cursor={card.cursor} width={size.width} height={size.height} />}
    {/* 铺满卡片的按钮给键盘与读屏用：看得见的最上面一张「转到」，后面的「挪到最前」。点击冒泡到卡片处理。 */}
    <button type="button" className="agent-view-screen soft-ring rounded-[inherit] focus-visible:soft-ring-active"
      aria-label={top ? t('chat.agentView.focus', { label: card.label }) : t('chat.agentView.bringToFront', { label: card.label })} />
  </div>
}

const CURSOR_VARS = {
  '--agent-cursor-halo-percent': `${Math.round(AGENT_CURSOR_STYLE.haloOpacity * 100)}%`,
  '--agent-cursor-size': `${AGENT_CURSOR_STYLE.dotSizePx}px`,
  '--agent-cursor-halo': `${AGENT_CURSOR_STYLE.haloSizePx}px`,
  '--agent-cursor-travel': `${AGENT_CURSOR_STYLE.travelMs}ms`,
  '--agent-cursor-fade': `${AGENT_CURSOR_STYLE.fadeMs}ms`,
  '--agent-cursor-idle': `${AGENT_CURSOR_STYLE.idleOpacity}`,
  '--agent-cursor-burst': `${AGENT_CURSOR_STYLE.clickBurstMs}ms`,
  '--agent-cursor-border': `${AGENT_CURSOR_STYLE.dotBorderPx}px`,
  '--agent-cursor-burst-scale': `${AGENT_CURSOR_STYLE.clickBurstScale}`,
} as CSSProperties

/**
 * 虚拟光标：结构与类名复用内置浏览器的 Agent 光标，数值取 AGENT_CURSOR_STYLE。
 * 光标消失（本轮结束）时保留最后的位置原地淡出；pulse 增加时换一个 key 重启点击扩散动画。
 */
function Cursor({ cursor, width, height }: { cursor: AgentViewCard['cursor']; width: number; height: number }) {
  const last = useRef({ x: 0.5, y: 0.5 }), pulse = useRef(cursor?.pulse)
  const [idle, setIdle] = useState(false), [burst, setBurst] = useState(0)
  if (cursor) last.current = { x: cursor.x, y: cursor.y }
  useEffect(() => {
    if (!cursor) return
    setIdle(false)
    const timer = setTimeout(() => setIdle(true), AGENT_CURSOR_STYLE.idleAfterMs)
    return () => clearTimeout(timer)
  }, [cursor?.x, cursor?.y, cursor?.pulse])
  useEffect(() => {
    if (cursor && pulse.current !== undefined && cursor.pulse > pulse.current) setBurst(value => value + 1)
    if (cursor) pulse.current = cursor.pulse
  }, [cursor?.pulse])
  return <div aria-hidden="true" className={cn('react-browser-agent-cursor', cursor && (idle ? 'is-idle' : 'is-active'), burst > 0 && 'is-click')}
    style={{ ...CURSOR_VARS, transform: `translate(${last.current.x * width}px,${last.current.y * height}px)` }}>
    <span className="react-browser-agent-cursor-halo" />
    <span key={burst} className="react-browser-agent-cursor-burst" />
    <span className="react-browser-agent-cursor-dot" />
  </div>
}

/**
 * 收起：停在原角的胶囊，被控网站的图标错开叠放（最多 3 个，核心给的是整叠，这里截），加一个「操控中」动态点；
 * 整叠都结束时换成对勾。点一下原地展开。
 */
function Capsule({ view, cards, corner, width, geometry }: { view: ReactAgentView; cards: readonly AgentViewEntry[]; corner: AgentViewCorner; width: number; geometry: Geometry }) {
  const { t } = useCoreMessages()
  // 胶囊贴在只有一张卡片时它的位置上（让开「来源」摘要卡的规则同展开时）：按一张算，停在哪不随叠着几张变。
  const rect = agentViewRect({ area: geometry.area, corner, width, aspect: cards[0]!.card.aspect, avoid: geometry.avoid })
  const style: CSSProperties = {
    ...(corner.endsWith('left') ? { left: rect.left } : { right: geometry.area.width - rect.left - rect.width }),
    ...(corner.startsWith('top') ? { top: rect.top } : { bottom: geometry.area.height - rect.top - rect.height }),
  }
  const done = cards.every(entry => entry.card.done)
  return <Tooltip>
    <TooltipTrigger asChild>
      <button type="button" className="agent-view-capsule popover-card soft-ring inline-flex items-center gap-2 rounded-full px-2 focus-visible:soft-ring-active" style={style}
        aria-label={t('chat.agentView.expand')} onClick={() => view.expand()}>
        <span className="flex -space-x-1.5">{cards.slice(0, AGENT_VIEW_CAPSULE_ICONS).map(entry => <SiteIcon key={entry.key} icon={entry.card.icon} className="agent-view-capsule-icon rounded-full bg-muted ring-2 ring-popover" />)}</span>
        {done
          ? <IconCheck className="size-3.5 text-success" stroke={3} />
          : <span className="size-2 rounded-full bg-primary animate-pulse motion-reduce:animate-none" />}
        <span className="sr-only">{done ? t('chat.agentView.done') : t('chat.agentView.controlling')}</span>
      </button>
    </TooltipTrigger>
    <TooltipContent side={corner.startsWith('top') ? 'bottom' : 'top'}>{t('chat.agentView.expand')}</TooltipContent>
  </Tooltip>
}

/** 网站图标；没有或加载失败时用地球图标占位。 */
function SiteIcon({ icon, className }: { icon?: string; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null)
  // 兜底图标用前景色：胶囊底与 bg-muted 在暗色下同一档亮度，弱化色的地球几乎看不出（验收 11-13）。
  if (!icon || failed === icon) return <span className={cn('inline-flex items-center justify-center bg-muted text-foreground', className)}><IconWorld className="size-3/4" /></span>
  return <img src={icon} alt="" draggable={false} className={cn('object-cover', className)} onError={() => setFailed(icon)} />
}
