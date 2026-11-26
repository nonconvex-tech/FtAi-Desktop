import type { ChatReference } from "./chat-reference.ts"

export type MessageChatReference = ChatReference & {
  origin: Extract<ChatReference["origin"], { type: "message" }>
}

export type FileSelectionChatReference = ChatReference & {
  origin:
    | Extract<ChatReference["origin"], { type: "file" }>
    | Extract<ChatReference["origin"], { type: "message" }>
}

export interface NumberedMessageAnnotation {
  reference: MessageChatReference
  number: number
}

export interface MessageAnnotationProjectionOptions {
  activeReferenceId?: string | null
  interactive?: boolean
  markerLabel?: (annotation: NumberedMessageAnnotation, active: boolean) => string
}

export function isMessageChatReference(
  reference: ChatReference,
): reference is MessageChatReference {
  return reference.origin.type === "message" && reference.presentation !== "selectedText"
}

export function isFileSelectionChatReference(
  reference: ChatReference,
): reference is FileSelectionChatReference {
  return reference.origin.type === "file" || reference.presentation === "selectedText"
}

/** 序号是 references 当前顺序的投影；删除后重新计算，绝不写回稳定 reference id。 */
export function numberMessageAnnotations(
  references: readonly ChatReference[],
): NumberedMessageAnnotation[] {
  return references
    .filter(isMessageChatReference)
    .map((reference, index) => ({ reference, number: index + 1 }))
}

export function nonMessageReferences(references: readonly ChatReference[]): ChatReference[] {
  return references.filter((reference) => !isMessageChatReference(reference))
}

/** 文件文字选区保持 references 原有顺序；同文件多次拖选也必须是多条独立项目。 */
export function fileSelectionReferences(
  references: readonly ChatReference[],
): FileSelectionChatReference[] {
  return references.filter(isFileSelectionChatReference)
}

/** 整文件 pointer 等其他引用继续使用原有逐条 pill，不计入“已选文本”数量。 */
export function otherNonMessageReferences(
  references: readonly ChatReference[],
): ChatReference[] {
  return references.filter((reference) => (
    !isFileSelectionChatReference(reference) && !isMessageChatReference(reference)
  ))
}

export interface AnnotationTextSlice {
  nodeIndex: number
  start: number
  end: number
}

/**
 * 把连续正文偏移拆到多个富文本 Text 节点上。
 *
 * 纯函数同时承担边界校验：DOM 因旧历史或渲染形态变化无法覆盖完整区间时返回空，调用方宁可
 * 不画高亮，也不能按 snapshot 搜索后静默标到另一处重复文本。
 */
export function annotationTextSlices(
  nodeLengths: readonly number[],
  start: number,
  end: number,
): AnnotationTextSlice[] {
  const total = nodeLengths.reduce((sum, length) => sum + Math.max(0, length), 0)
  if (
    !Number.isSafeInteger(start)
    || !Number.isSafeInteger(end)
    || start < 0
    || end <= start
    || end > total
  ) return []

  const slices: AnnotationTextSlice[] = []
  let cursor = 0
  for (let nodeIndex = 0; nodeIndex < nodeLengths.length; nodeIndex += 1) {
    const length = Math.max(0, nodeLengths[nodeIndex] ?? 0)
    const nodeEnd = cursor + length
    const sliceStart = Math.max(start, cursor)
    const sliceEnd = Math.min(end, nodeEnd)
    if (sliceEnd > sliceStart) {
      slices.push({
        nodeIndex,
        start: sliceStart - cursor,
        end: sliceEnd - cursor,
      })
    }
    cursor = nodeEnd
  }
  return slices
}

const HIGHLIGHT_ATTR = "data-chat-annotation-highlight"
const MARKER_ATTR = "data-chat-annotation-marker"

function clearMessageAnnotationHighlights(root: HTMLElement) {
  const touchedSegments = new Set<HTMLElement>()
  root.querySelectorAll<HTMLElement>(`[${MARKER_ATTR}]`).forEach((marker) => {
    const segment = marker.closest<HTMLElement>("[data-quote-segment-id]")
    if (segment) touchedSegments.add(segment)
    marker.remove()
  })
  // querySelectorAll 是外层优先；反向拆除可先解开内层重叠标注，再安全解开外层。
  const highlights = Array.from(root.querySelectorAll<HTMLElement>(`[${HIGHLIGHT_ATTR}]`))
  for (let index = highlights.length - 1; index >= 0; index -= 1) {
    const highlight = highlights[index]
    const segment = highlight.closest<HTMLElement>("[data-quote-segment-id]")
    if (segment) touchedSegments.add(segment)
    highlight.replaceWith(...Array.from(highlight.childNodes))
  }
  // normalize 整个 Markdown 视图会合并或删掉 React 管理的文本节点。只合并 dangerouslySetInnerHTML
  // 接管且本轮确实被拆分过的正文 segment，绝不触碰 React 管理的兄弟节点。
  for (const segment of touchedSegments) segment.normalize()
}

function textNodesWithin(root: HTMLElement): Text[] {
  const showText = root.ownerDocument.defaultView?.NodeFilter.SHOW_TEXT ?? 4
  const walker = root.ownerDocument.createTreeWalker(root, showText)
  const nodes: Text[] = []
  let node = walker.nextNode()
  while (node) {
    nodes.push(node as Text)
    node = walker.nextNode()
  }
  return nodes
}

/** 激活态只切换既有投影节点的 class，保留 DOM 身份才能让放大与收起动画双向生效。 */
export function updateMessageAnnotationActiveState(
  root: HTMLElement,
  annotations: readonly NumberedMessageAnnotation[],
  options: Pick<MessageAnnotationProjectionOptions, "activeReferenceId" | "markerLabel"> = {},
) {
  const activeReferenceId = options.activeReferenceId ?? null
  const annotationsById = new Map(
    annotations.map((annotation) => [annotation.reference.id, annotation]),
  )

  for (const highlight of root.querySelectorAll<HTMLElement>(`[${HIGHLIGHT_ATTR}]`)) {
    highlight.classList.toggle(
      "chat-message-annotation-highlight-active",
      highlight.getAttribute(HIGHLIGHT_ATTR) === activeReferenceId,
    )
  }
  for (const marker of root.querySelectorAll<HTMLElement>(`[${MARKER_ATTR}]`)) {
    const referenceId = marker.getAttribute(MARKER_ATTR)
    const active = referenceId === activeReferenceId
    marker.classList.toggle("chat-message-annotation-marker-active", active)
    if (!marker.hasAttribute("aria-pressed")) continue
    marker.setAttribute("aria-pressed", String(active))
    const annotation = referenceId ? annotationsById.get(referenceId) : undefined
    const markerLabel = annotation ? options.markerLabel?.(annotation, active) : undefined
    if (markerLabel) marker.setAttribute("aria-label", markerLabel)
    else marker.removeAttribute("aria-label")
  }
}

/**
 * 按持久化锚点把当前 annotation 投影到 Markdown DOM。
 *
 * Markdown 正文经 dangerouslySetInnerHTML 由 React 整体替换，局部 mark/span 不进入虚拟 DOM；每次来源或
 * annotations 变化都先完整拆除旧投影再重建，不让这些临时节点与 React 的更新交错。
 */
export function applyMessageAnnotationHighlights(
  root: HTMLElement,
  annotations: readonly NumberedMessageAnnotation[],
  options: MessageAnnotationProjectionOptions = {},
): number {
  clearMessageAnnotationHighlights(root)
  if (!annotations.length) return 0
  let applied = 0

  for (const annotation of annotations) {
    const selection = annotation.reference.origin.selection
    if (!selection) continue
    const segment = Array.from(
      root.querySelectorAll<HTMLElement>("[data-quote-segment-id]"),
    ).find((candidate) => candidate.dataset.quoteSegmentId === selection.segmentId)
    if (!segment) continue

    const textNodes = textNodesWithin(segment)
    const slices = annotationTextSlices(
      textNodes.map((node) => node.data.length),
      selection.start,
      selection.end,
    )
    if (!slices.length) continue
    let markerAnchor: { element: HTMLElement; append: boolean } | null = null
    // 从后往前包裹，前方 Text 节点的偏移不会被后方 split/surround 改写。
    for (let sliceIndex = slices.length - 1; sliceIndex >= 0; sliceIndex -= 1) {
      const slice = slices[sliceIndex]
      const textNode = textNodes[slice.nodeIndex]
      if (!textNode) continue
      // markdown-it 会在块之间生成纯换行 Text 节点；高亮它们会铺满空白行，并把编号带到表格外。
      if (!textNode.data.slice(slice.start, slice.end).trim()) continue
      // 无论是否完整覆盖 Markdown 块，都只包裹实际文字；块级铺底会把段落余白和表格单元格一并染色。
      const range = root.ownerDocument.createRange()
      range.setStart(textNode, slice.start)
      range.setEnd(textNode, slice.end)
      const highlight = root.ownerDocument.createElement("mark")
      highlight.className = "chat-message-annotation-highlight"
      highlight.setAttribute(HIGHLIGHT_ATTR, annotation.reference.id)
      range.surroundContents(highlight)
      markerAnchor ??= { element: highlight, append: false }
    }

    if (!markerAnchor) continue
    const marker = root.ownerDocument.createElement("span")
    marker.className = "chat-message-annotation-marker"
    marker.setAttribute(MARKER_ATTR, annotation.reference.id)
    // marker 可能因选区落在链接末尾而被插入 <a> 内，但它不是链接的一部分，必须隔离链接交互。
    marker.setAttribute("data-resource-link-ignore", "true")
    marker.dataset.annotationNumber = String(annotation.number)
    if (annotation.reference.comment) {
      marker.dataset.annotationComment = annotation.reference.comment
    }
    if (options.interactive) {
      marker.setAttribute("role", "button")
      marker.setAttribute("tabindex", "0")
      marker.setAttribute("aria-pressed", "false")
    } else {
      marker.setAttribute("aria-hidden", "true")
    }
    if (markerAnchor.append) markerAnchor.element.append(marker)
    else markerAnchor.element.after(marker)
    applied += 1
  }

  updateMessageAnnotationActiveState(root, annotations, options)
  return applied
}
