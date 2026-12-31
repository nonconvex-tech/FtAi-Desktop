import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useStore } from 'zustand'
import type { ChatReference, Message as ChatMessage } from '@/types'
import type { PresentedChatMessage } from '@/lib/chat-turn-presentation'
import { getForkableAssistantMessageIds } from '@/lib/chat-message-edit'
import { conversationContentKey } from '@/lib/conversation-scroll'
import { stampedMessageIds, formatMessageTime } from '@/lib/time'
import { presentMessages } from '@/composables/react/chat-presentation'
import { useConversationScroll } from '@/composables/react/useConversationScroll'
import { usePausableStore } from '@/composables/react/usePausableStore'
import { useConversationQuote } from '@/composables/react/useConversationQuote'
import { useQuoteReveal } from '@/composables/react/useQuoteReveal'
import { useMessageTarget } from '@/composables/react/useMessageTarget'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Message } from './Message'
import { Button } from '../ui/Button'
import { Notice } from '../ui/Notice'
import { AnnotationEditor } from './AnnotationEditor'
import { MessageEditCard } from './MessageEdit'
import { TurnRail } from './TurnRail'
import { PendingSteers } from './QueuedMessages'
import { useHostedChatExtras } from './hosted-chat-extras'

const EMPTY: readonly ChatMessage[] = []
/** 末尾保留的活跃消息条数：不加 content-visibility: auto，确保流式输出与贴底锚点测量稳定。 */
const RECENT_VISIBLE_COUNT = 3
/** 列表本身不画空态，新对话由 ChatIntro 承担。 */
/** `paused`：所在视图隐藏但保活时停止跟随消息，流式输出不再在后台渲染这条会话；回到前台时取最新消息。 */
export const MessageList = memo(function MessageList({ sessionId, mainSessionId, bottomInset = 0, paused = false }: { sessionId?: string; mainSessionId?: string; bottomInset?: number; paused?: boolean } = {}) {
  const application = useApplication(), core = useCoreMessages(), { t } = core, { workspace } = application
  const id = useStore(workspace.store, state => sessionId ?? mainSessionId ?? state.currentSessionId)
  const messages = usePausableStore(workspace.messages.store, state => (id ? state.messages.get(id) : undefined) ?? EMPTY, paused)
  const cwd = useStore(workspace.store, state => id ? state.sessions.get(id)?.cwd : undefined)
  const history = useStore(application.chat.store, state => id ? state.sessions.get(id)?.history ?? 'idle' : 'idle')
  const cache = useRef<PresentedChatMessage[]>([])
  const entries = useMemo(() => cache.current = presentMessages(messages, cache.current), [messages])
  const frame = useRef<HTMLDivElement>(null), host = useRef<HTMLDivElement>(null), column = useRef<HTMLDivElement>(null), menu = useRef<HTMLDivElement>(null)
  const [portal, setPortal] = useState<HTMLDivElement | null>(null)
  // 列表级一次算出可编辑用户消息与可分叉助手集合：避免每条消息的 MessageAction 各自订阅 messages.store 逐帧扫描。
  const { lastUser, editableMessageId, forkableMessageIds } = useMemo(() => {
    let latestUser: ChatMessage | undefined
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]!.role === 'user') { latestUser = messages[index]; break }
    }
    return {
      lastUser: latestUser,
      editableMessageId: latestUser?.turnId ? latestUser.id : null,
      forkableMessageIds: getForkableAssistantMessageIds(messages),
    }
  }, [messages])
  const running = useStore(application.chat.store, state => !!id && !!state.sessions.get(id)?.running)
  const pendingSteers = useStore(application.chat.store, state => {
    const session = id ? state.sessions.get(id) : undefined
    return session ? `${session.claimed.length}:${session.unread.length}` : ''
  })
  // 插话出队时只有操作行消失，正文还在，贴底跟随也要响应高度变化。
  const contentKey = conversationContentKey(messages)
  const followKey = `${contentKey}:${running}:${pendingSteers}:${bottomInset}`
  // 已安排页复用主对话交互，但不覆盖首页同一会话的滚动位置。
  const { jump, interrupt } = useConversationScroll(host, column, workspace, id, history === 'loaded', contentKey, followKey, lastUser?.id, !mainSessionId, paused)
  useMessageTarget(application, id, messages, history === 'loaded' && !paused)
  // 首页隐藏时与定时任务页可能是同一个会话：定位请求只用一次，留给看得见的那份列表。
  useQuoteReveal(host, jump, application.quoteSources, paused ? null : id)
  // 只订阅跨会话编辑卡片的目标 id，不订阅整份 EditState：编辑框打字不再唤醒整个 MessageList。
  const detachedEditMessageId = useStore(application.threads.store, () => {
    const edit = application.threads.editFor(id)
    return edit && edit.targetId === id ? edit.message.id : null
  })
  const addQuote = (sessionId: string, reference: ChatReference) =>
    application.threads.quoteReference(sessionId, reference) ?? application.composer.addReference(sessionId, reference)
  const quote = useConversationQuote(host, column, menu, workspace, id, addQuote, application.isSessionVisible)
  // 「在侧聊中提问」只在主对话里、来源会话能开侧聊时提供；编辑消息时同样可用。
  const sideChat = useStore(workspace.store, () => !sessionId && !!id && application.sideChats.parentAvailable(id))
  const historicalCutoff = entries.length - RECENT_VISIBLE_COUNT
  // 托管视图给的对话开头与末尾（如主动助理的工单摘要、结束标记），历史读完后画在消息前后
  const extras = useHostedChatExtras(sessionId ? null : id)
  const stamped = useMemo(() => extras?.timestamps ? stampedMessageIds(entries.map(entry => entry.message)) : null, [extras?.timestamps, entries])
  return <div ref={frame} className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip react-chat-selection">
    <div ref={host} data-chat-message-list className="react-chat-scroll-host min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto outline-none" aria-label={t('chatContent.messages')} tabIndex={-1}>
      <div ref={column} className="react-chat-content flex min-w-0 flex-col" style={bottomInset > 0 ? { paddingBottom: bottomInset } : undefined}>
        {history === 'loading' && <p role="status" className="py-4 text-xs text-muted-foreground">{t('chatContent.historyLoading')}</p>}
        {history === 'error' && <Notice tone="danger" className="my-4" title={t('chatContent.historyFailed')} action={<Button size="sm" variant="ghost" onClick={() => { if (id) void application.chat.ensureHistory(id) }}>{t('common.retry')}</Button>} />}
        {history !== 'loading' && extras?.header}
        {/* 消息 id 只在一个对话里唯一：按对话分组，切换时整组重建，展开状态等不会带到另一个对话的同名消息上。 */}
        <Fragment key={id}>
          {entries.map((entry, index) => <Fragment key={entry.message.id}>
            {stamped?.has(entry.message.id) && <p className="pb-1 pt-6 text-center text-xs tabular-nums text-muted-foreground">
              <time dateTime={new Date(entry.message.createdAt).toISOString()}>{formatMessageTime(entry.message.createdAt, core.locale(), t('time.yesterday'))}</time>
            </p>}
            <Message
              entry={entry}
              cwd={cwd}
              last={index === entries.length - 1}
              canEdit={entry.message.role === 'user' && entry.message.id === editableMessageId}
              canFork={forkableMessageIds.has(entry.message.id)}
              historical={index < historicalCutoff}
            />
          </Fragment>)}
        </Fragment>
        {history !== 'loading' && extras?.footer}
        {id && <PendingSteers sessionId={id} cwd={cwd} />}
        {detachedEditMessageId && !messages.some(message => message.id === detachedEditMessageId) && <MessageEditCard sessionId={id!} />}
      </div>
    </div>
    <ScrollThumb frame={frame} host={host} column={column} onInteract={interrupt} />
    <TurnRail entries={entries} host={host} column={column} bottomInset={bottomInset} onJump={jump} />
    {/* 选中文字浮层：按下不抢焦点、不清选区。材质按 UI 规范「文本选中浮层」用 popover-card。 */}
    {quote.capture && <div ref={menu} data-chat-quote-menu className="react-chat-quote-menu popover-card flex select-none items-center gap-0.5 rounded-lg p-0.5" style={{ left: quote.position?.left ?? 0, top: quote.position?.top ?? 0, visibility: quote.position ? 'visible' : 'hidden' }} role="toolbar" aria-label={t('chat.quote.menuLabel')} onPointerDown={event => event.preventDefault()}>
      <Button variant="ghost" size="sm" onMouseDown={event => event.preventDefault()} onClick={() => { const referenceId = quote.quote(); if (referenceId && id) (application.threads.editFor(id) ? application.threads : application.composer).editAnnotation(id, referenceId, true) }}>{t('chat.quote.reply')}</Button>
      {sideChat && <Button variant="ghost" size="sm" onMouseDown={event => event.preventDefault()} onClick={() => { const reference = quote.takeReference(); if (reference && id) void application.sideChats.addReferences(id, [reference]) }}>{t('chat.quote.askInSideChat')}</Button>}
    </div>}
    <div ref={setPortal} className="react-annotation-portal" data-chat-annotation-overlay-host />
    <AnnotationEditor host={host} column={column} portal={portal} sessionId={id} />
  </div>
})

/**
 * 消息区自绘滚动条：滚动、指针贴近右缘 18px 或拖动时显现，
 * 停下 700ms 后淡出，悬停变粗、可拖动。位置与显隐直接写 DOM，滚动与流式增长都不触发 React 渲染。
 */
function ScrollThumb({ frame, host, column, onInteract }: { frame: RefObject<HTMLDivElement>; host: RefObject<HTMLDivElement>; column: RefObject<HTMLDivElement>; onInteract?: () => void }) {
  const thumb = useRef<HTMLDivElement>(null)
  const interactRef = useRef(onInteract)
  interactRef.current = onInteract
  useLayoutEffect(() => {
    const container = frame.current, element = host.current, body = column.current, bar = thumb.current
    if (!container || !element || !body || !bar) return
    let height = 0, timer: ReturnType<typeof setTimeout> | undefined, hover = false, near = false, dragging = false, startY = 0, startTop = 0
    // 任何活跃事件都立即显现并重置隐藏计时；到期时仍在悬停、贴边或拖动就继续显示。
    function flash() {
      bar!.classList.add('is-visible'); clearTimeout(timer)
      timer = setTimeout(() => { if (!dragging && !hover && !near) bar!.classList.remove('is-visible') }, 700)
    }
    function hovered() { bar!.classList.toggle('is-hover', hover || dragging) }
    function compute() {
      const { scrollTop, scrollHeight, clientHeight } = element!
      bar!.hidden = scrollHeight - clientHeight <= 1
      if (bar!.hidden) { bar!.classList.remove('is-visible'); return }
      height = Math.max(Math.round(clientHeight / scrollHeight * clientHeight), 24)
      const track = scrollHeight - clientHeight
      bar!.style.top = `${track > 0 ? Math.round(scrollTop / track * (clientHeight - height)) : 0}px`
      bar!.style.height = `${height}px`
    }
    function scrolled() { compute(); flash() }
    // 用坐标判定贴边而不是热区元素：热区会拦截滚轮，右侧滚动失灵。只在贴边状态切换时续命。
    function moved(event: PointerEvent) { const next = event.clientX > element!.getBoundingClientRect().right - 18; if (next !== near) { near = next; flash() } }
    function left() { if (near) { near = false; flash() } }
    function enter() { hover = true; hovered(); flash() }
    function exit() { hover = false; hovered(); flash() }
    function down(event: PointerEvent) { interactRef.current?.(); dragging = true; startY = event.clientY; startTop = element!.scrollTop; bar!.setPointerCapture?.(event.pointerId); hovered(); flash() }
    function drag(event: PointerEvent) {
      if (!dragging) return
      const { scrollHeight, clientHeight } = element!, track = scrollHeight - clientHeight, room = clientHeight - height
      if (track > 0 && room > 0) element!.scrollTop = startTop + (event.clientY - startY) / room * track
    }
    function up(event: PointerEvent) { if (!dragging) return; dragging = false; bar!.releasePointerCapture?.(event.pointerId); hovered(); flash() }
    const observer = new ResizeObserver(compute)
    // 底部留白写在内容列的 padding 上，变化时 content-box 不变，按 border-box 观察滚动长度才会跟着重算。
    observer.observe(element); observer.observe(body, { box: 'border-box' })
    element.addEventListener('scroll', scrolled, { passive: true })
    container.addEventListener('pointermove', moved); container.addEventListener('pointerleave', left)
    bar.addEventListener('pointerenter', enter); bar.addEventListener('pointerleave', exit); bar.addEventListener('pointerdown', down)
    bar.addEventListener('pointermove', drag); bar.addEventListener('pointerup', up); bar.addEventListener('pointercancel', up)
    compute()
    return () => {
      clearTimeout(timer); observer.disconnect()
      element.removeEventListener('scroll', scrolled)
      container.removeEventListener('pointermove', moved); container.removeEventListener('pointerleave', left)
      bar.removeEventListener('pointerenter', enter); bar.removeEventListener('pointerleave', exit); bar.removeEventListener('pointerdown', down)
      bar.removeEventListener('pointermove', drag); bar.removeEventListener('pointerup', up); bar.removeEventListener('pointercancel', up)
    }
  }, [frame, host, column])
  return <div ref={thumb} className="react-chat-scroll-thumb" aria-hidden="true" />
}
