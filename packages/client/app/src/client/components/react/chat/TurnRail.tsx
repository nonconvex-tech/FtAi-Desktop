import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react'
import type { PresentedChatMessage } from '@/lib/chat-turn-presentation'
import { conversationTurns, turnPreview, type ConversationTurn } from '@/composables/react/chat-presentation'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@ftai/design-system'

/** 少于这么多轮不显示：一两屏就看得完，导航条只是噪音（同 Codex）。 */
const MIN_TURNS = 4
/** 消息列左侧留白窄于这个宽度就隐藏，导航条不压正文。导航条左距 12px、宽 36px，正好放进 48px（同 Codex 的门槛）。 */
const MIN_GUTTER = 48
/** 算「正在看」时视口上缘让出的距离：刚滚过顶边的一轮不算在看（同 Codex）。 */
const TOP_EDGE = 16
/** 指向一道时，前后各几道跟着放大。 */
const NEIGHBORS = 3
/** 首次悬停沿用全局提示延迟 400ms，相邻横线间切换 300ms 内立即切出（同 Codex）。 */
const PREVIEW_DELAY_MS = 400
const PREVIEW_SKIP_DELAY_MS = 300

type Range = readonly [number, number]
type Anchor = { left: number; top: number; width: number; height: number }

/**
 * 消息导航条（仿 Codex 线程左侧的导航条）：每轮一道短横线，悬停预览这一轮的输入与回复，点击滚到这一轮。
 * 只读消息列的 DOM 定位，滚动交给 useConversationScroll 返回的 onJump；轮数不够或左侧放不下时整条不渲染。
 */
export const TurnRail = memo(function TurnRail({ entries, host, column, bottomInset, onJump }: {
  entries: readonly PresentedChatMessage[]
  host: RefObject<HTMLDivElement>
  column: RefObject<HTMLDivElement>
  bottomInset: number
  onJump: (target: HTMLElement, onArrive?: () => void) => void
}) {
  const { t } = useCoreMessages()
  const cache = useRef<ConversationTurn[]>([])
  const turns = useMemo(() => cache.current = conversationTurns(entries, cache.current), [entries])
  const shown = useGutterFits(host, column) && turns.length >= MIN_TURNS
  // 流式增量每次都换 entries，轮次 id 不变时测量与监听不重建；不显示时不测量。
  const ids = shown ? turns.map(turn => turn.id).join('\n') : ''
  const current = useCurrentTurns(host, column, ids, bottomInset)
  const nav = useRef<HTMLElement>(null), list = useRef<HTMLDivElement>(null)
  // focused 只记键盘焦点：鼠标点击也会把焦点留在按钮上，若也算指向，滚动时那道会一直拉满，「正在看」的加深被压住。
  const [hovered, setHovered] = useState<number | null>(null), [focused, setFocused] = useState<number | null>(null)
  const pointed = hovered ?? focused
  const [previewOpen, setPreviewOpen] = useState(false)
  const [anchor, setAnchor] = useState<Anchor | null>(null)
  const previewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const closedAt = useRef(0), openRef = useRef(false)
  const overflow = useOverflow(list, ids)
  const closePreview = useCallback(() => {
    clearTimeout(previewTimer.current)
    previewTimer.current = undefined
    if (openRef.current) closedAt.current = Date.now()
    openRef.current = false
    setPreviewOpen(false)
  }, [])
  useEffect(() => () => clearTimeout(previewTimer.current), [])
  useEffect(() => {
    clearTimeout(previewTimer.current)
    previewTimer.current = undefined
    if (!shown || pointed === null) {
      if (openRef.current) closedAt.current = Date.now()
      openRef.current = false
      setPreviewOpen(false)
      return
    }
    if (focused !== null || openRef.current || Date.now() - closedAt.current <= PREVIEW_SKIP_DELAY_MS) {
      openRef.current = true
      setPreviewOpen(true)
      return
    }
    previewTimer.current = setTimeout(() => {
      previewTimer.current = undefined
      openRef.current = true
      setPreviewOpen(true)
    }, PREVIEW_DELAY_MS)
  }, [shown, pointed, focused])
  useLayoutEffect(() => {
    if (!previewOpen || pointed === null) { setAnchor(null); return }
    const rail = nav.current, container = list.current
    if (!rail || !container) return
    const measure = () => {
      const item = container.children[pointed] as HTMLElement | undefined
      if (!item) { setAnchor(null); return }
      const box = item.getBoundingClientRect(), base = rail.getBoundingClientRect()
      const next = { left: box.left - base.left, top: box.top - base.top, width: box.width, height: box.height }
      setAnchor(prev => prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height ? prev : next)
    }
    measure()
    container.addEventListener('scroll', measure, { passive: true })
    return () => container.removeEventListener('scroll', measure)
  }, [previewOpen, pointed])
  // 导航条自己溢出时，让正在看的那道留在可见范围里；指针或焦点在导航条上时不动，免得列表在手下跑开。
  useLayoutEffect(() => {
    const element = list.current, item = current && element?.children[current[0]] as HTMLElement | undefined
    if (!element || !item || pointed !== null) return
    if (item.offsetTop < element.scrollTop) element.scrollTop = item.offsetTop
    else if (item.offsetTop + item.offsetHeight > element.scrollTop + element.clientHeight) element.scrollTop = item.offsetTop + item.offsetHeight - element.clientHeight
  }, [current, pointed])
  const jump = useCallback((id: string) => {
    const target = column.current && promptElements(column.current).get(id)
    if (!target) return
    // 滚动停稳后让落点的气泡闪一下，眼睛马上能找到是哪一条：平滑滚动要几百毫秒，点击时就闪会在途中淡完。减弱动效时不闪。
    const highlight = 'color-mix(in srgb, var(--foreground) 14%, var(--user-message-bg))'
    onJump(target, () => {
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) target.querySelector('.user-message-bubble')?.animate(
        [{ backgroundColor: highlight }, { backgroundColor: highlight, offset: 0.35 }, { backgroundColor: 'var(--user-message-bg)' }],
        { duration: 1200, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' },
      )
    })
  }, [column, onJump])
  if (!shown) return null
  // 只有一道可以 Tab 进来（roving tabindex），上下方向键在导航条内移动，轮数再多也不拖长 Tab 序列。
  const tabStop = focused ?? current?.[0] ?? turns.length - 1
  const pointedTurn = pointed !== null ? turns[pointed] : undefined
  function keyDown(event: KeyboardEvent<HTMLElement>) {
    // 位置按实际获得焦点的那道算：鼠标点过之后再按方向键，焦点在按钮上但 focused 为空。
    const index = [...(list.current?.children ?? [])].indexOf(event.target as Element)
    if (index < 0) return
    const next = event.key === 'ArrowUp' ? index - 1 : event.key === 'ArrowDown' ? index + 1 : event.key === 'Home' ? 0 : event.key === 'End' ? turns.length - 1 : null
    if (next === null) return
    event.preventDefault()
    ;(list.current?.children[Math.max(0, Math.min(next, turns.length - 1))] as HTMLElement | undefined)?.focus()
  }
  return <nav ref={nav} aria-label={t('chat.turnRail.label')} className="chat-turn-rail" style={{ '--chat-turn-rail-bottom': `${bottomInset}px` } as CSSProperties}
    onKeyDown={keyDown} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(null) }}>
    <div ref={list} className="chat-turn-rail-list scrollbar-none" data-pointed={pointed === null ? undefined : ''} data-overflow={overflow ? '' : undefined} onPointerLeave={() => setHovered(null)}>
      {turns.map((turn, index) => {
        const distance = pointed === null ? undefined : Math.abs(index - pointed)
        return <RailItem key={turn.id} index={index} turnId={turn.id} distance={distance !== undefined && distance <= NEIGHBORS ? distance : undefined}
          current={!!current && index >= current[0] && index <= current[1]} tabStop={index === tabStop} onHover={setHovered} onFocus={setFocused} onJump={jump} />
      })}
    </div>
    {/* 单一共享的预览卡：200 轮对话不挂 200 个独立的浮层状态机，只在悬停或键盘聚焦时按需挂出 1 个。
        预览是两行摘录的卡片而不是纯文字标签，用 HoverCard；开合由上面的计时与指向状态受控，锚点是与横线同位的隐形占位。 */}
    {previewOpen && pointedTurn && anchor && <HoverCard open onOpenChange={open => { if (!open) closePreview() }}>
      <HoverCardTrigger asChild><span aria-hidden="true" className="pointer-events-none absolute" style={{ left: anchor.left, top: anchor.top, width: anchor.width, height: anchor.height }} /></HoverCardTrigger>
      <HoverCardContent side="right" className="w-80 max-w-[calc(100vw-1rem)]"><TurnPreview turn={pointedTurn} /></HoverCardContent>
    </HoverCard>}
  </nav>
})

/** 单个横线按钮不挂独立的预览且只接收 turnId，流式增量不重绘已有轮次按钮。 */
const RailItem = memo(function RailItem({ index, turnId, distance, current, tabStop, onHover, onFocus, onJump }: {
  index: number; turnId: string; distance?: number; current: boolean; tabStop: boolean
  onHover: (index: number) => void; onFocus: (index: number) => void; onJump: (id: string) => void
}) {
  const { t, n } = useCoreMessages()
  return <button type="button" className="chat-turn-rail-item soft-ring rounded-sm focus-visible:soft-ring-active" tabIndex={tabStop ? 0 : -1}
    aria-label={t('chat.turnRail.jump', { position: n(index + 1) })} aria-current={current || undefined} data-distance={distance}
    onPointerEnter={() => onHover(index)} onFocus={event => { if (event.currentTarget.matches(':focus-visible')) onFocus(index) }} onClick={() => onJump(turnId)}>
    <span className="chat-turn-rail-marker" aria-hidden="true" />
  </button>
})

/** 只在预览弹出时挂载，摘录随这一轮的消息变化重算。 */
function TurnPreview({ turn }: { turn: ConversationTurn }) {
  const { t } = useCoreMessages()
  const text = useMemo(() => turnPreview(turn), [turn])
  return <>
    <p className="truncate font-medium text-foreground">{text.prompt || t('chat.turnRail.noText')}</p>
    {text.reply && <p className="mt-1 line-clamp-3 text-xs text-muted-foreground">{text.reply}</p>}
  </>
}

/** 消息列里每条用户气泡的节点，按消息 id 取。只看列的直接子节点：折进回答详情里的同轮输入不是一轮的起点。 */
function promptElements(column: HTMLElement) {
  const elements = new Map<string, HTMLElement>()
  for (const child of column.children) if (child instanceof HTMLElement && child.dataset.messageId) elements.set(child.dataset.messageId, child)
  return elements
}

/** 消息列左侧的留白够不够放导航条。窗口、侧栏、右栏或摘要卡片让位都会改宽度，按尺寸变化重算。 */
function useGutterFits(host: RefObject<HTMLDivElement>, column: RefObject<HTMLDivElement>) {
  const [fits, setFits] = useState(false)
  useLayoutEffect(() => {
    const element = host.current, body = column.current
    if (!element || !body) return
    const measure = () => setFits(body.getBoundingClientRect().left - element.getBoundingClientRect().left >= MIN_GUTTER)
    const observer = new ResizeObserver(measure)
    observer.observe(element); observer.observe(body)
    measure()
    return () => observer.disconnect()
  }, [host, column])
  return fits
}

/**
 * 正在看的几轮：一轮从它的用户气泡顶边算到下一轮的气泡顶边，和视口（去掉顶边让出的距离与底部输入框遮住的部分）相交就算。
 * 滚动按动画帧合并；内容增长、窗口缩放由 ResizeObserver 触发。结果不变时不更新状态。
 */
function useCurrentTurns(host: RefObject<HTMLDivElement>, column: RefObject<HTMLDivElement>, ids: string, bottomInset: number) {
  const [range, setRange] = useState<Range | null>(null)
  const insetRef = useRef(bottomInset)
  insetRef.current = bottomInset
  const scheduleRef = useRef(() => {})
  useLayoutEffect(() => {
    const element = host.current, body = column.current
    if (!element || !body || !ids) { scheduleRef.current = () => {}; return }
    const order = ids.split('\n')
    let frame = 0
    function measure() {
      frame = 0
      const box = element!.getBoundingClientRect(), top = box.top + TOP_EDGE, bottom = box.bottom - insetRef.current, nodes = promptElements(body!)
      const starts = order.map(id => nodes.get(id)?.getBoundingClientRect().top)
      let first = -1, last = -1
      for (let index = 0; index < starts.length; index++) {
        const start = starts[index], end = index + 1 < starts.length ? starts[index + 1] : Infinity
        if (start === undefined || end === undefined) continue
        if (start < bottom && end > top) { if (first < 0) first = index; last = index }
      }
      setRange(previous => first < 0 ? null : previous?.[0] === first && previous[1] === last ? previous : [first, last])
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(measure) }
    scheduleRef.current = schedule
    const observer = new ResizeObserver(schedule)
    observer.observe(element); observer.observe(body, { box: 'border-box' })
    element.addEventListener('scroll', schedule, { passive: true })
    measure()
    return () => { scheduleRef.current = () => {}; cancelAnimationFrame(frame); observer.disconnect(); element.removeEventListener('scroll', schedule) }
  }, [host, column, ids])
  useLayoutEffect(() => { scheduleRef.current() }, [bottomInset])
  return range
}

/** 导航条超出最大高度、自己能滚时为真，用来加上下渐隐，提示还有更多（列表不画滚动条）。轮次变化或从隐藏到显示时重新挂监听。 */
function useOverflow(list: RefObject<HTMLDivElement>, ids: string) {
  const [overflow, setOverflow] = useState(false)
  useLayoutEffect(() => {
    const element = list.current
    if (!element) return
    const measure = () => setOverflow(element.scrollHeight > element.clientHeight + 1)
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    return () => observer.disconnect()
  }, [list, ids])
  return overflow
}
