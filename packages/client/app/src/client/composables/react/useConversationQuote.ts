import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { ReactWorkspace } from '@/stores/react/workspace'
import { annotationTextFragments } from '@/lib/chat-annotation'
import { resolveQuoteSelection, type QuoteSelection } from '@/lib/chat-quote-selection'
import { quoteMenuPosition, quoteRangeAnchorRect, rectIntersectsViewport } from '@/lib/chat-quote-menu'
import { createMessageReference } from '@/lib/chat-reference'
import { messagePosition } from '@/services/chat.service'
import type { ReactThreadOps } from '@/stores/react/thread-ops'

interface Capture extends QuoteSelection { range: Range }
/** 捕获与位置分开：滚动只重算视口锚点，不清掉结构化引用；全部监听/高亮由这一列表拥有。 */
export function useConversationQuote(host: RefObject<HTMLDivElement>, column: RefObject<HTMLDivElement>, menu: RefObject<HTMLDivElement>, workspace: ReactWorkspace, sessionId: string | null, edits?: Pick<ReactThreadOps, 'quoteReference'>, visible?: (id: string) => boolean) {
  const id = 'react-quote-'+useId().replace(/[^a-zA-Z0-9_-]/g, ''), captured = useRef<Capture | null>(null)
  const [capture, setCapture] = useState<Capture | null>(null), [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const reposition = useRef(() => {}), clearRef = useRef(() => {})
  useLayoutEffect(() => {
    const element = host.current, content = column.current
    if (!element || !content) return
    let frame = 0, active = true
    const api = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights
    const Highlight = (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
    const style = document.createElement('style')
    style.textContent = `::highlight(${id}) { background: color-mix(in srgb, var(--primary) 40%, transparent); } [data-quote-owner="${id}"]::selection, [data-quote-owner="${id}"] ::selection { background: transparent; }`
    function clear() { captured.current = null; setCapture(null); setPosition(null); api?.delete(id); element!.removeAttribute('data-quote-owner') }
    function place() {
      frame = 0
      const value = captured.current, popup = menu.current
      if (!active || !value || !popup) return
      if (!element!.contains(value.body)) { clear(); return }
      const rect = quoteRangeAnchorRect(Array.from(value.range.getClientRects()), value.range.getBoundingClientRect())
      if (!rectIntersectsViewport(rect, element!.getBoundingClientRect())) { setPosition(null); return }
      const bounds = content!.getBoundingClientRect(), size = popup.getBoundingClientRect()
      const next = quoteMenuPosition({ anchor: rect, menu: size, viewportWidth: window.innerWidth, horizontalBounds: bounds })
      setPosition(old => old?.left === next.left && old.top === next.top ? old : { left: next.left, top: next.top })
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(place) }
    function selection(event: Event) {
      if (event.target instanceof Element && event.target.closest('[data-chat-quote-menu]')) return
      const selected = window.getSelection()
      if (!selected?.rangeCount || selected.isCollapsed) { clear(); return }
      const range = selected.getRangeAt(0), resolved = resolveQuoteSelection(range)
      if (!resolved || !element!.contains(resolved.body)) { clear(); return }
      const value = { ...resolved, range: range.cloneRange() }
      captured.current = value; setCapture(value)
      if (api && Highlight) {
        if (!style.isConnected) document.head.append(style)
        // 只给实际文字着色：原生选区跨块时会把段落余白和表格单元格一起铺色，包裹元素又会与 React 更新正文冲突。
        api.set(id, new Highlight(...annotationTextFragments(resolved.body, resolved.selection).map(({ node, start, end }) => {
          const fragment = document.createRange(); fragment.setStart(node, start); fragment.setEnd(node, end); return fragment
        })))
        element!.setAttribute('data-quote-owner', id)
      }
      schedule()
    }
    function down(event: Event) { if (!(event.target instanceof Element && event.target.closest('[data-chat-quote-menu]'))) clear() }
    function key(event: KeyboardEvent) { if (event.key === 'Escape') clear(); else if (event.shiftKey || event.key.startsWith('Arrow')) selection(event) }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      // 脱离视口的 Range 只保留引用数据，不占 Esc；可见浮标关闭后本次按键不能继续武装停止。
      if (captured.current && menu.current?.style.visibility !== 'hidden' && menu.current?.getClientRects().length) event.preventDefault()
      clear()
    }
    document.addEventListener('keydown', escape)
    const observer = new ResizeObserver(schedule); observer.observe(element); observer.observe(content)
    element.addEventListener('pointerdown', down); element.addEventListener('pointerup', selection); element.addEventListener('keyup', key); element.addEventListener('scroll', schedule, { passive: true }); window.addEventListener('resize', schedule)
    reposition.current = place; clearRef.current = clear
    clear()
    return () => { active = false; document.removeEventListener('keydown', escape); cancelAnimationFrame(frame); observer.disconnect(); element.removeEventListener('pointerdown', down); element.removeEventListener('pointerup', selection); element.removeEventListener('keyup', key); element.removeEventListener('scroll', schedule); window.removeEventListener('resize', schedule); api?.delete(id); style.remove(); element.removeAttribute('data-quote-owner'); captured.current = null }
  }, [host, column, menu, workspace, sessionId, id])
  useLayoutEffect(() => { if (capture) reposition.current() }, [capture])
  function takeReference() {
    const value = captured.current
    if (!value || !sessionId || !(visible ? visible(sessionId) : workspace.store.getState().currentSessionId === sessionId)) return null
    const session = workspace.getSession(sessionId)
    if (!session) return null
    const reference = createMessageReference({ messageId: value.source.messageId, role: value.source.role, content: value.text, selection: value.selection, position: messagePosition(workspace.messages.get(sessionId) ?? [], value.source.messageId) })
    window.getSelection()?.removeAllRanges(); clearRef.current()
    return reference
  }
  return { capture, position, takeReference, quote() {
    const reference = takeReference(), session = workspace.getSession(sessionId)
    if (!reference || !session || !sessionId) return false
    const edited = edits?.quoteReference(sessionId, reference)
    return (edited ?? workspace.updateLocal(sessionId, { draftReferences: [...(workspace.drafts.get(sessionId).draftReferences ?? []), reference] })) ? reference.id : false
  } }
}
