import { useEffect, useRef, type RefObject } from 'react'
import { useStore } from 'zustand'
import { annotationTextFragments } from '@/lib/chat-annotation'
import { resolveQuoteSelection } from '@/lib/chat-quote-selection'
import { matchRanges, textSegments } from '@/lib/chat-reveal'
import type { createQuoteSources, QuoteRevealRequest } from '@/stores/react/quote-sources'
import type { ScrollTarget } from './useConversationScroll'

/** 文字标出多久后褪去；样式见 markdown.css 的 `::highlight(chat-quote-source)`。 */
const HIGHLIGHT_MS = 2000
const HIGHLIGHT_NAME = 'chat-quote-source'
/** 要找的文字在收起的过程或长消息里时，等消息展开出来的帧数。 */
const EXPAND_FRAMES = 4
/** 停稳后再对几次落点。 */
const CORRECTIONS = 2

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

/** 要标出的文字；找不到时为空。 */
function requestedRanges(message: Element, request: QuoteRevealRequest): Range[] {
  if (request.match) {
    const { terms, textIndex } = request.match
    return matchRanges(textIndex === undefined ? [message] : textSegments(message, textIndex), terms)
  }
  const range = passageRange(message, request)
  return range ? [range] : []
}

/** 搜索命中的消息里标不出关键词时（如命中被排版拆开），让整条消息闪一下。减弱动效时不闪。 */
function flash(message: HTMLElement) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const highlight = 'color-mix(in oklch, var(--primary) 16%, transparent)'
  message.animate([{ backgroundColor: highlight }, { backgroundColor: highlight, offset: 0.35 }, { backgroundColor: 'transparent' }], { duration: 1200, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' })
}

type Jump = (target: ScrollTarget, onArrive?: () => void, align?: 'start' | 'center', instant?: boolean) => void

/** 执行「跳回引用原文」与搜索命中的定位：滚到那段文字并短暂标出；找不到准确位置时只滚到那条消息。 */
export function useQuoteReveal(host: RefObject<HTMLElement>, jump: Jump, sources: ReturnType<typeof createQuoteSources>, sessionId: string | null) {
  const request = useStore(sources.store, state => state.request?.sessionId === sessionId ? state.request : null)
  const fade = useRef<ReturnType<typeof setTimeout>>(undefined)
  // 请求在找到位置时就清掉，落点的校正在那之后，不能随这次 effect 一起取消；换会话、又来了新的请求时才取消。
  const correction = useRef(0)
  useEffect(() => () => { cancelAnimationFrame(correction.current); clearTimeout(fade.current); CSS.highlights?.delete(HIGHLIGHT_NAME) }, [sessionId])
  useEffect(() => {
    if (!request) return
    let frame = 0, waited = 0
    cancelAnimationFrame(correction.current)
    /**
     * 目标附近没画过的历史消息按估计的高度占位（content-visibility），滚到跟前才量出真实高度，第一次的落点会偏：停稳后下一帧再滚
     * 一次。已经在位时这一次不会动；用户中途自己滚动时不回调，也就不再校正。
     */
    function scroll(target: ScrollTarget, align: 'start' | 'center', arrived: () => void, round = 0) {
      jump(target, () => {
        if (round === CORRECTIONS) arrived()
        else correction.current = requestAnimationFrame(() => scroll(target, align, arrived, round + 1))
      }, align, !!request!.match)
    }
    function locate() {
      const message = [...host.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? []].find(element => element.dataset.messageId === request!.messageId)
      const ranges = message ? requestedRanges(message, request!) : []
      if (!ranges.length && waited++ < EXPAND_FRAMES) { frame = requestAnimationFrame(locate); return }
      sources.finish(request!)
      if (!message) return
      // 目标消息自己先按真实高度排好：占位时盒子很矮，里面的文字却按完整内容算位置，照它滚过去盒子仍在视口外，这条消息一直不画，
      // 停在后面几条消息上。之后不再改回占位，只多画这一条。
      message.style.contentVisibility = 'visible'
      const first = ranges[0]
      if (!first) { scroll(message, 'start', () => { if (request!.match) flash(message) }); return }
      // 按这段文字居中，不按它所在的元素：长消息整段是一个元素，比视口还高
      scroll(first, 'center', () => {
        clearTimeout(fade.current)
        CSS.highlights?.set(HIGHLIGHT_NAME, new Highlight(...ranges))
        fade.current = setTimeout(() => CSS.highlights?.delete(HIGHLIGHT_NAME), HIGHLIGHT_MS)
      })
    }
    locate()
    return () => cancelAnimationFrame(frame)
  }, [request, host, jump, sources])
}
