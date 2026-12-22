import { useEffect, useRef, type RefObject } from 'react'
import { useStore } from 'zustand'
import { annotationTextFragments } from '@/lib/chat-annotation'
import { resolveQuoteSelection } from '@/lib/chat-quote-selection'
import type { createQuoteSources, QuoteRevealRequest } from '@/stores/react/quote-sources'

/** 原文标出多久后褪去；样式见 markdown.css 的 `::highlight(chat-quote-source)`。 */
const HIGHLIGHT_MS = 2000
const HIGHLIGHT_NAME = 'chat-quote-source'
/** 原文在收起的过程或长消息里时，等消息展开出来的帧数。 */
const EXPAND_FRAMES = 4

/** 引用的原文在来源消息里的位置。内容与引用当时不一致（渲染方式变过）时返回 null，不标到别的文字上。 */
function passageRange(message: Element, { selection, content }: QuoteRevealRequest): Range | null {
  const fragments = selection ? annotationTextFragments(message, selection) : []
  const first = fragments[0], last = fragments[fragments.length - 1]
  if (!first || !last) return null
  const range = message.ownerDocument.createRange()
  range.setStart(first.node, first.start)
  range.setEnd(last.node, last.end)
  return resolveQuoteSelection(range)?.text === content ? range : null
}

/** 执行「跳回引用原文」：滚到所引的文字并短暂标出；找不到准确位置时只滚到那条消息。 */
export function useQuoteReveal(host: RefObject<HTMLElement>, jump: (target: HTMLElement, onArrive?: () => void, align?: 'start' | 'center') => void, sources: ReturnType<typeof createQuoteSources>, sessionId: string | null) {
  const request = useStore(sources.store, state => state.request?.sessionId === sessionId ? state.request : null)
  const fade = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => { clearTimeout(fade.current); CSS.highlights?.delete(HIGHLIGHT_NAME) }, [])
  useEffect(() => {
    if (!request) return
    let frame = 0, waited = 0
    function locate() {
      const message = [...host.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? []].find(element => element.dataset.messageId === request!.messageId)
      const range = message ? passageRange(message, request!) : null
      if (!range && waited++ < EXPAND_FRAMES) { frame = requestAnimationFrame(locate); return }
      sources.finish(request!)
      if (!message) return
      if (!range) { jump(message); return }
      const target = range.startContainer.parentElement!
      jump(target, () => {
        clearTimeout(fade.current)
        CSS.highlights?.set(HIGHLIGHT_NAME, new Highlight(range))
        fade.current = setTimeout(() => CSS.highlights?.delete(HIGHLIGHT_NAME), HIGHLIGHT_MS)
      }, 'center')
    }
    locate()
    return () => cancelAnimationFrame(frame)
  }, [request, host, jump, sources])
}
