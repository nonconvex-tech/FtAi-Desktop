import type { AnnotationTextFragment } from "./chat-annotation.ts"
import type { MessageReferenceSelection } from "./chat-reference.ts"
import { quoteMarkdown } from "./quote-markdown.ts"

/**
 * 一段连续的 Markdown 正文。一条助手消息可能有多段正文，中间夹着工具状态，
 * 因此按正文节点而不是 messageId 判断两处文字是否连续。
 */
const BODY_SELECTOR = "[data-quote-message-id]"
/** 正文里的顶层块。流式输出逐块更新，文本偏移以块为基准，其他块重新渲染时锚点仍然有效。 */
const SEGMENT_SELECTOR = "[data-quote-segment-id]"
/** 全局样式只放开这类元素的文字选择；Range 盖到的其他文字，用户并没有选中。 */
const SELECTABLE_SELECTOR = ".text-selectable"

/** 选中片段的归属信息，由消息 DOM 上的稳定 data-* 标记提供。 */
export interface QuoteSelectionSource {
  messageId: string
  role: "user" | "assistant"
}

export interface QuoteSelection {
  body: HTMLElement
  source: QuoteSelectionSource
  selection: MessageReferenceSelection
  /** 选中内容的 Markdown。 */
  text: string
}

type AnchoredText = AnnotationTextFragment & { segment: HTMLElement }

/**
 * 按文档顺序给出 Range 实际盖住的文字，跳过只含空白的部分。
 *
 * 不直接使用 Range 的两个端点：三击整段时终点落在下一段开头，拖过正文末尾时终点落在操作栏，
 * 这些端点都没有盖住文字，不代表用户选到了那里。
 */
function* coveredText(range: Range): Generator<AnnotationTextFragment> {
  const root = range.commonAncestorContainer
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  // 从起点开始遍历；整列对话都在公共祖先里时，不必扫过前面的消息。
  walker.currentNode = range.startContainer
  let current: Node | null = range.startContainer.nodeType === Node.TEXT_NODE
    ? range.startContainer
    : walker.nextNode()
  for (; current; current = walker.nextNode()) {
    if (range.comparePoint(current, 0) > 0) return
    if (!range.intersectsNode(current)) continue
    const node = current as Text
    const start = node === range.startContainer ? range.startOffset : 0
    const end = node === range.endContainer ? range.endOffset : node.data.length
    if (node.data.slice(start, end).trim()) yield { node, start, end }
  }
}

/** 块内某个 Text 节点之前的文本长度，与批注投影按 Text 节点累计的口径一致。 */
function textOffsetWithin(segment: Element, node: Text): number {
  const walker = segment.ownerDocument.createTreeWalker(segment, NodeFilter.SHOW_TEXT)
  let offset = 0
  for (let current = walker.nextNode(); current && current !== node; current = walker.nextNode()) {
    offset += (current as Text).data.length
  }
  return offset
}

/**
 * 解析选区的归属与文本锚点；选中的文字必须全部来自同一段正文，否则返回 null。
 *
 * 行情卡片与插件渲染的代码块在正文里但没有文本锚点，可以夹在选区中间，但不进引用内容，也不能单独引用。
 */
export function resolveQuoteSelection(range: Range): QuoteSelection | null {
  let body: HTMLElement | null = null
  let first: AnchoredText | null = null
  let last: AnchoredText | null = null
  for (const text of coveredText(range)) {
    const parent = text.node.parentElement
    if (!parent?.closest(SELECTABLE_SELECTOR)) continue
    const owner = parent.closest<HTMLElement>(BODY_SELECTOR)
    if (!owner || (body && owner !== body)) return null
    body = owner
    const segment = parent.closest<HTMLElement>(SEGMENT_SELECTOR)
    if (!segment) continue
    last = { ...text, segment }
    first ??= last
  }
  if (!body || !first || !last) return null

  const { quoteMessageId: messageId, quoteMessageRole: role } = body.dataset
  const segmentId = first.segment.dataset.quoteSegmentId
  const endSegmentId = last.segment.dataset.quoteSegmentId
  if (!messageId || (role !== "user" && role !== "assistant") || !segmentId || !endSegmentId) return null
  const covered = body.ownerDocument.createRange()
  covered.setStart(first.node, first.start)
  covered.setEnd(last.node, last.end)
  const segments = Array.from(body.querySelectorAll(SEGMENT_SELECTOR))
  return {
    body,
    source: { messageId, role },
    selection: {
      segmentId,
      start: textOffsetWithin(first.segment, first.node) + first.start,
      ...(endSegmentId !== segmentId && { endSegmentId }),
      end: textOffsetWithin(last.segment, last.node) + last.end,
    },
    text: quoteMarkdown(covered, segments.slice(segments.indexOf(first.segment), segments.indexOf(last.segment) + 1)),
  }
}
