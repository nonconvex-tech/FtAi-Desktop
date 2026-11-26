import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { useStore } from 'zustand'
import { IconArrowsDiagonalMinimize2, IconCheck, IconEyeOff, IconWorld } from '@tabler/icons-react'
import { AGENT_CURSOR_STYLE } from '@shared/browser/agent/agent-overlay-style'
import { agentViewFits, agentViewRect, clampAgentViewWidth, nearestAgentViewCorner, resolveAgentViewAspect, type AgentViewCorner, type AgentViewRect } from '@/lib/agent-view/agent-view-geometry'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'
import type { AgentViewEntry, AgentViewGesture, ReactAgentView } from '@/stores/react/agent-view'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import { cn } from '@/lib/utils'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/DropdownMenu'

/** 按下后移动超过这么多像素才算拖动或调大小，否则松手算点画面（无依据，常见的拖动阈值）。 */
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
 * 这里只读核心状态、发操作，并为每张卡片给一个画面容器（`attach`）；挂不挂画面由核心定（只有最前那张取流），画面由画面源自己挂。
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
  if (hidden || !state.visible || !geometry || !state.cards.length) return null
  // 停靠的角上放不下（例如「来源」摘要卡被内容撑满了右侧整列）：这次不显示，容器撤掉、核心随之停流；
  // 空间回来（摘要卡变矮、窗口变高、换了角）时重新显示。顶栏的「操控中」照常提示正在操控。
  if (!agentViewFits({ area: geometry.area, corner: state.corner, width: state.width, aspect: state.cards[0]!.card.aspect, avoid: geometry.avoid })) return null
  return <div className="agent-view-layer">
    {state.collapsed
      ? <Capsule view={view} cards={state.cards} corner={state.corner} width={state.width} geometry={geometry} />
      : <Stack view={view} sessionId={sessionId} cards={state.cards} corner={state.corner} width={state.width} gesture={state.gesture} geometry={geometry} measure={measure} />}
  </div>
}
const noSubscription = () => () => {}

/**
 * 量对话区与要避开的元素（对话区内的局部坐标）；工作区被隐藏（宽高为 0）时保留上一次的值。
 * `measure` 立刻重量并返回最新几何，手势开始与松手时也调它，免得按过时的输入框位置吸附。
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

/** 离停靠角最远的那个角：只有这里的手柄能在小窗保持贴角的同时跟着指针走。 */
function freeCorner(corner: AgentViewCorner): AgentViewCorner {
  return ({ 'top-left': 'bottom-right', 'top-right': 'bottom-left', 'bottom-left': 'top-right', 'bottom-right': 'top-left' } as const)[corner]
}

/** 拖动中的位移，或调大小中的长边（与核心的 width 同义：横版是宽、竖版是高）。 */
type Motion = { kind: 'drag'; dx: number; dy: number } | { kind: 'resize'; long: number }
/**
 * 一次指针操作。按在画面上是 press、按在手柄上是 resize-press，移动过阈值才变成 drag / resize 并向核心开始手势；
 * 只按下松开不算调大小，也就不写偏好。
 */
type Pointer = { id: number; x: number; y: number; kind: 'press' | 'drag' | 'resize-press' | 'resize'; card?: AgentViewCard; startLong: number; drag?: AgentViewGesture<AgentViewCorner>; resize?: AgentViewGesture<number> }

function Stack({ view, sessionId, cards, corner, width, gesture, geometry, measure }: { view: ReactAgentView; sessionId: string; cards: readonly AgentViewEntry[]; corner: AgentViewCorner; width: number; gesture: 'drag' | 'resize' | null; geometry: Geometry; measure: () => Geometry | null }) {
  const { t } = useCoreMessages()
  const front = cards[0]!.card
  const [motion, setMotion] = useState<Motion | null>(null)
  const [menuOpen, setMenuOpen] = useState(false), [hideTip, setHideTip] = useState(false)
  const pointer = useRef<Pointer | null>(null)
  const shownLong = motion?.kind === 'resize' ? motion.long : width
  const base = agentViewRect({ area: geometry.area, corner, width: shownLong, aspect: front.aspect, avoid: geometry.avoid })
  // 拖动中整张卡片始终留在对话区里（贴着边界算，不留停靠时的边距）：拖出去会盖住侧栏和标题栏。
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
   * 但 React 的合成事件仍会沿组件树冒泡到这里；不挡掉的话，点菜单项会被当成「点画面」：小窗捕获指针、
   * 菜单项收不到松手（选不中），松手后还会跳到被控标签（验收 11-13）。
   */
  const own = (event: ReactPointerEvent<HTMLElement>) => event.currentTarget.contains(event.target as Node)
  const start = (event: ReactPointerEvent<HTMLElement>, kind: 'press' | 'resize-press') => {
    if (event.button !== 0 || !own(event)) return
    const key = (event.target as Element).closest<HTMLElement>('[data-agent-view-card]')?.dataset.agentViewCard
    pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY, kind, startLong: width, card: cards.find(entry => entry.key === key)?.card ?? front }
    if (kind === 'resize-press') event.stopPropagation()
    measure()
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const move = (event: ReactPointerEvent<HTMLElement>) => {
    const current = pointer.current
    if (!current || current.id !== event.pointerId) return
    // 没有按键还在移动：松手没送到这里（被别的东西截走了）。直接放弃，不写偏好，免得之后的移动一直在调大小。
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
    if (current.kind === 'press') current.card?.focus()
    else if (current.kind === 'drag') {
      // 松手时重量一次，按最新的对话区吸附。
      const fresh = measure() ?? geometry
      void current.drag?.release(nearestAgentViewCorner(rect, fresh.area))
    } else if (current.kind === 'resize') void current.resize?.release(shownLong)
    setMotion(null)
  }
  const cancel = () => { pointer.current?.drag?.cancel(); pointer.current?.resize?.cancel(); pointer.current = null; setMotion(null) }
  // 窄卡片上域名胶囊和按钮会挡住画面上沿一大块（复验 11-13）：只留图标，按钮缩小。可访问名称不变。
  const compact = rect.width < COMPACT_CONTROLS_BELOW_PX
  const controlButton = cn('rounded-full', compact && 'size-5 [&_svg]:size-3')

  return <div role="group" aria-label={t('chat.agentView.title')} className={cn('agent-view', motion ? 'is-dragging' : 'is-settling')}
    data-gesture={motion?.kind} data-resize-corner={freeCorner(corner)}
    style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
    onPointerDown={event => { if (!(event.target as Element).closest('[data-agent-view-control]')) start(event, 'press') }}
    onPointerMove={move} onPointerUp={end} onPointerCancel={cancel} onLostPointerCapture={event => { if (pointer.current?.id === event.pointerId) cancel() }}>
    {cards.map((entry, depth) => <CardView key={entry.key} view={view} entry={entry} depth={depth} count={cards.length} width={rect.width} height={rect.height} />)}
    <div className="agent-view-controls" data-agent-view-control {...(menuOpen ? { 'data-open': '' } : {})} {...(compact ? { 'data-compact': '' } : {})}>
      <span className={compact ? 'sr-only' : 'popover-card min-w-0 truncate rounded-full px-2 py-0.5 text-2xs text-popover-foreground'}>{front.label}</span>
      <span className="ms-auto inline-flex shrink-0 items-center gap-0.5 popover-card rounded-full p-0.5">
        <Tooltip>
          <TooltipTrigger asChild><Button variant="ghost" size="icon-2xs" className={controlButton} aria-label={t('chat.agentView.collapse')} onClick={() => view.collapse()}><IconArrowsDiagonalMinimize2 /></Button></TooltipTrigger>
          <TooltipContent side="bottom">{t('chat.agentView.collapse')}</TooltipContent>
        </Tooltip>
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          {/* 菜单开着时不弹 tooltip，免得盖住菜单（同 ProjectPicker）。 */}
          <Tooltip open={hideTip && !menuOpen} onOpenChange={setHideTip}>
            <TooltipTrigger asChild><DropdownMenuTrigger asChild><Button variant="ghost" size="icon-2xs" className={controlButton} aria-label={t('chat.agentView.hide')}><IconEyeOff /></Button></DropdownMenuTrigger></TooltipTrigger>
            <TooltipContent side="bottom">{t('chat.agentView.hide')}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => { void view.hideSession(sessionId) }}>{t('chat.agentView.hideSession')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => { void view.hideAllRunning() }}>{t('chat.agentView.hideAllRunning')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </div>
    {/* 手柄捕获指针后，移动与松手冒泡到外层统一处理。 */}
    <div className="agent-view-resize" data-agent-view-control data-corner={freeCorner(corner)} aria-hidden="true" onPointerDown={event => start(event, 'resize-press')} />
  </div>
}
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max))

/** 一张卡片：画面容器交给核心（核心决定何时挂画面），其上叠完成效果、「画面不可用」与虚拟光标。 */
function CardView({ view, entry, depth, count, width, height }: { view: ReactAgentView; entry: AgentViewEntry; depth: number; count: number; width: number; height: number }) {
  const { t } = useCoreMessages()
  const frame = useRef<HTMLDivElement>(null)
  const { card, key } = entry
  useLayoutEffect(() => {
    const node = frame.current
    return node ? view.attach(key, node) : undefined
  }, [view, key])
  const front = depth === 0
  return <div className="agent-view-card" data-agent-view-card={key}
    {...(depth ? { 'data-depth': '' } : {})} aria-hidden={front ? undefined : true}
    style={{ zIndex: count - depth, '--agent-view-depth': depth } as CSSProperties}>
    {/* 画面源往这个容器里挂 video；React 不管它的子节点。 */}
    <div ref={frame} className="agent-view-frame" />
    {card.unavailable && <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-muted text-xs text-muted-foreground">
      <SiteIcon icon={card.icon} className="size-6 rounded-full" />{t('chat.agentView.unavailable')}
    </div>}
    {/* 完成效果排在「画面不可用」之后、盖在它上面：取流失败的卡片本轮结束时同样显示网站图标加对勾（验收 11-13）。 */}
    {card.done && <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/70">
      <span className="relative inline-flex">
        <SiteIcon icon={card.icon} className="size-8 rounded-full" />
        <span className="absolute -right-1 -bottom-1 inline-flex size-4 items-center justify-center rounded-full bg-success text-primary-foreground"><IconCheck className="size-3" stroke={3} /></span>
      </span>
      <span className="sr-only">{t('chat.agentView.done')}</span>
    </div>}
    {front && <Cursor cursor={card.cursor} width={width} height={height} />}
    {/* 键盘激活点画面；指针点击由外层在松手时判断（区分点击与拖动）。 */}
    {front && <button type="button" className="agent-view-screen soft-ring rounded-[inherit] focus-visible:soft-ring-active" aria-label={t('chat.agentView.focus', { label: card.label })}
      onClick={event => { if (event.detail === 0) card.focus() }} />}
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

/** 收起：停在原角的胶囊，被控网站的图标错开叠放，加一个「操控中」动态点；点一下原地展开。 */
function Capsule({ view, cards, corner, width, geometry }: { view: ReactAgentView; cards: readonly AgentViewEntry[]; corner: AgentViewCorner; width: number; geometry: Geometry }) {
  const { t } = useCoreMessages()
  // 胶囊贴在展开时小窗的那个停靠角上（下方的角同样让开输入框）。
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
        <span className="flex -space-x-1.5">{cards.map(entry => <SiteIcon key={entry.key} icon={entry.card.icon} className="agent-view-capsule-icon rounded-full bg-muted ring-2 ring-popover" />)}</span>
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
