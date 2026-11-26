import {
  createMarkdownEditorBoundary,
  createMarkdownEditorDataMention,
  createMarkdownEditorSessionMention,
  createMarkdownEditorLink,
  createMarkdownEditorMention,
  createMarkdownEditorSkill,
  markdownEditorBoundaryText,
  markdownEditorRenderableLine,
  markdownEditorSerializedText,
  parseMarkdownEditorTokens,
} from '@/lib/markdown-links'

/*
 * 输入框是 contenteditable：DOM 里只有文本、<br>、ZWSP 边界和不可编辑 token（Skill / 插件 / 数据 / 链接 chip）。
 * 草稿以序列化后的 Markdown 文本为准，光标位置用「序列化文本偏移」表示，下面的函数负责两者互相换算。
 */

function nodeSerializedLength(node: Node): number {
  if (node instanceof HTMLElement && node.dataset.editorBoundary === 'true') {
    return markdownEditorBoundaryText(node).length
  }
  if (node instanceof HTMLElement && node.dataset.editorToken === 'true') {
    return node.dataset.serialized?.length ?? 0
  }
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue?.length ?? 0
  if (node instanceof HTMLBRElement) return 1
  return Array.from(node.childNodes).reduce(
    (length, child) => length + nodeSerializedLength(child),
    0,
  )
}

export function serializeEditorNode(node: Node): string {
  if (node instanceof HTMLElement && node.dataset.editorBoundary === 'true') {
    return markdownEditorBoundaryText(node)
  }
  if (node instanceof HTMLElement && node.dataset.editorToken === 'true') {
    return node.dataset.serialized ?? ''
  }
  if (node.nodeType === Node.TEXT_NODE)
    return markdownEditorSerializedText(node.nodeValue ?? '')
  if (node instanceof HTMLBRElement) return '\n'

  let result = ''
  for (const child of Array.from(node.childNodes)) {
    const isBlock =
      child instanceof HTMLDivElement || child instanceof HTMLParagraphElement
    if (isBlock && result && !result.endsWith('\n')) result += '\n'
    result += serializeEditorNode(child)
  }
  return result
}

export function syncEditorEmptyState(editor: HTMLElement, value: string) {
  editor.dataset.empty = value ? 'false' : 'true'
  if (!value && !editor.hasChildNodes()) {
    // WKWebView 对完全空的 contenteditable 会把光标贴到行盒顶部；保留真实换行节点提供稳定的排版基准。
    editor.append(document.createElement('br'))
  }
}

function appendEditorText(parent: DocumentFragment, value: string) {
  const lines = value.split('\n')
  lines.forEach((line, index) => {
    if (index) parent.append(document.createElement('br'))
    if (line)
      parent.append(document.createTextNode(markdownEditorRenderableLine(line)))
  })
}

function offsetInsideNode(
  node: Node,
  target: Node,
  targetOffset: number,
): number | null {
  if (node instanceof HTMLElement && node.dataset.editorBoundary === 'true') {
    if (node !== target && !node.contains(target)) return null
    if (target.nodeType === Node.TEXT_NODE) {
      return (target.nodeValue ?? '')
        .slice(0, targetOffset)
        .replace(/\u200B/g, '').length
    }
    return targetOffset > 0 ? markdownEditorBoundaryText(node).length : 0
  }
  if (node instanceof HTMLElement && node.dataset.editorToken === 'true') {
    if (node === target)
      return targetOffset > 0 ? nodeSerializedLength(node) : 0
    return node.contains(target) ? nodeSerializedLength(node) : null
  }
  if (node === target) {
    if (node.nodeType === Node.TEXT_NODE)
      return Math.min(targetOffset, nodeSerializedLength(node))
    return Array.from(node.childNodes)
      .slice(0, targetOffset)
      .reduce((length, child) => length + nodeSerializedLength(child), 0)
  }
  let offset = 0
  for (const child of Array.from(node.childNodes)) {
    const inside = offsetInsideNode(child, target, targetOffset)
    if (inside !== null) return offset + inside
    offset += nodeSerializedLength(child)
  }
  return null
}

function domPositionAtOffset(
  editor: HTMLElement,
  offset: number,
): { node: Node; offset: number } {
  let remaining = Math.max(0, offset)
  const children = Array.from(editor.childNodes)
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]
    const length = nodeSerializedLength(child)
    if (
      child instanceof HTMLElement &&
      child.dataset.editorBoundary === 'true' &&
      remaining === 0
    ) {
      return {
        node: child.firstChild ?? child,
        offset: child.firstChild ? 1 : 0,
      }
    }
    if (child.nodeType === Node.TEXT_NODE && remaining <= length) {
      return { node: child, offset: remaining }
    }
    if (child instanceof HTMLBRElement && remaining === length) {
      const boundary = children[index + 1]
      if (
        boundary instanceof HTMLElement &&
        boundary.dataset.editorBoundary === 'true'
      ) {
        return {
          node: boundary.firstChild ?? boundary,
          offset: boundary.firstChild ? 1 : 0,
        }
      }
    }
    if (
      child instanceof HTMLElement &&
      child.dataset.editorToken === 'true' &&
      remaining <= length
    ) {
      const boundary = children[index + (remaining === 0 ? -1 : 1)]
      if (
        boundary instanceof HTMLElement &&
        boundary.dataset.editorBoundary === 'true'
      ) {
        return {
          node: boundary.firstChild ?? boundary,
          offset: boundary.firstChild ? 1 : 0,
        }
      }
    }
    if (remaining <= length) {
      return { node: editor, offset: remaining === 0 ? index : index + 1 }
    }
    remaining -= length
  }
  return { node: editor, offset: editor.childNodes.length }
}

/**
 * 编辑器的偏移模型只认扁平的文本/<br>/边界/token 结构。Chromium 对含换行的 insertText
 * 会把后续各行包进 <div> 块，块级节点隐含的换行在序列化时会被补上、但不计入偏移长度，
 * 导致全选剪切、复制等按偏移切片的操作少掉若干字符。这里逐行插入并用 insertLineBreak
 * 产生 <br>；连续的原生编辑命令仍合并为同一步撤销。
 */
export function insertEditorLines(value: string): boolean {
  return value.split('\n').every((line, index) => {
    if (index && !document.execCommand('insertLineBreak')) return false
    return !line || document.execCommand('insertText', false, line)
  })
}

/**
 * 以序列化前缀长度取光标偏移。仅在 DOM 混入块级节点、editorSelection 的偏移会少算
 * 隐含换行时使用；块级节点被 renderEditor 抹平后仍走常规偏移模型。
 */
export function serializedCaretOffset(editor: HTMLElement): number | null {
  const selection = window.getSelection()
  if (!selection?.rangeCount) return null
  const range = selection.getRangeAt(0)
  if (!editor.contains(range.startContainer)) return null
  const prefix = document.createRange()
  prefix.setStart(editor, 0)
  prefix.setEnd(range.startContainer, range.startOffset)
  return serializeEditorNode(prefix.cloneContents()).length
}

/** 同行文本、chip 与边界节点可能存在 1~2px 基线差，超过该容差才视为跨视觉行。 */
const VISUAL_LINE_TOLERANCE_PX = 2

function nonEmptyRects(rects: DOMRectList | null | undefined): DOMRect[] {
  if (!rects) return []
  return Array.from(rects).filter((rect) => rect.height > 0)
}

/**
 * 判断折叠光标是否位于编辑器的首视觉行（up）或末视觉行（down）。
 *
 * 不能仅按 `\n` 判定逻辑行：长文本无换行符但因宽度自动软折成多行时，
 * 第 2 视觉行按 ↑ 应先上移到第 1 视觉行，而非直接触发历史消息回溯；
 * 对称地，末逻辑行发生软折行时，按 ↓ 也应先移到下一视觉行。
 */
export function isCaretAtVisualEdge(
  editor: HTMLElement,
  direction: 'up' | 'down',
  value: string,
  offset: number,
): boolean {
  if (!value) return true
  if (direction === 'up') {
    if (value.slice(0, offset).includes('\n')) return false
    if (offset <= 0) return true
  } else {
    if (value.slice(offset).includes('\n')) return false
    if (offset >= value.length) return true
  }

  const selection = window.getSelection()
  if (!selection?.rangeCount || !selection.isCollapsed) return true
  const range = selection.getRangeAt(0)
  if (!editor.contains(range.startContainer)) return true

  const boundaryRange = document.createRange()
  if (direction === 'up') {
    boundaryRange.setStart(editor, 0)
    boundaryRange.setEnd(range.startContainer, range.startOffset)
  } else {
    boundaryRange.setStart(range.startContainer, range.startOffset)
    boundaryRange.setEnd(editor, editor.childNodes.length)
  }

  const boundaryRects = nonEmptyRects(boundaryRange.getClientRects?.())
  // 无布局环境（如未模拟几何信息的 jsdom）退回到上面的硬换行逻辑行判断。
  if (!boundaryRects.length) return true

  const caretRects = nonEmptyRects(range.getClientRects?.())
  // 软折行交界处的折叠 Range 会同时返回上一行尾与下一行首两个矩形，取最后一个对应当前下游视觉行；
  // 折叠在元素节点边界上可能返回空列表，此时回退到边界区间紧邻光标一侧的矩形。
  const caretRect =
    caretRects[caretRects.length - 1] ??
    (direction === 'up'
      ? boundaryRects[boundaryRects.length - 1]
      : boundaryRects[0])

  if (direction === 'up') {
    return !boundaryRects.some(
      (rect) => rect.bottom <= caretRect.top + VISUAL_LINE_TOLERANCE_PX,
    )
  }
  return !boundaryRects.some(
    (rect) => rect.top >= caretRect.bottom - VISUAL_LINE_TOLERANCE_PX,
  )
}

/** 无框架的编辑器适配；主输入框与 mention 编辑器共用同一 DOM、token 和序列化偏移模型。 */
export function createComposerEditor(
  getElement: () => HTMLElement | null,
  getText: () => string,
) {
  let lastEditorValue = ''
  function serializeEditor() {
    const element = getElement()
    const value = element ? serializeEditorNode(element) : ''
    return value === '\n' ? '' : value
  }

  function renderEditor(value: string) {
    const editor = getElement()
    if (!editor) return
    const fragment = document.createDocumentFragment()
    for (const token of parseMarkdownEditorTokens(value)) {
      if (token.type === 'text') appendEditorText(fragment, token.value)
      else if (token.type === 'plugin') {
        // 与 Skill/link 一致，chip 两侧加 ZWSP 边界，避免光标陷进不可编辑节点。
        fragment.append(createMarkdownEditorBoundary())
        fragment.append(
          createMarkdownEditorMention(
            token.label,
            token.pluginId,
            token.serialized,
          ),
        )
        fragment.append(createMarkdownEditorBoundary())
      } else if (token.type === 'dataMention') {
        fragment.append(createMarkdownEditorBoundary())
        fragment.append(
          createMarkdownEditorDataMention(token.label, token.serialized),
        )
        fragment.append(createMarkdownEditorBoundary())
      } else if (token.type === 'sessionMention') {
        fragment.append(createMarkdownEditorBoundary())
        fragment.append(
          createMarkdownEditorSessionMention(token.label, token.serialized),
        )
        fragment.append(createMarkdownEditorBoundary())
      } else if (token.type === 'skill') {
        // 与 Markdown 链接一致，chip 两侧加 ZWSP 边界：WebKit 无法把光标停在不可编辑
        // 节点旁，没有边界时光标会陷进 chip 内部、方向键失效。
        fragment.append(createMarkdownEditorBoundary())
        fragment.append(
          createMarkdownEditorSkill(
            token.label,
            token.skillPath,
            token.serialized,
          ),
        )
        fragment.append(createMarkdownEditorBoundary())
      } else {
        fragment.append(
          createMarkdownEditorBoundary(),
          createMarkdownEditorLink(token),
          createMarkdownEditorBoundary(),
        )
      }
    }
    editor.replaceChildren(fragment)
    syncEditorEmptyState(editor, value)
    lastEditorValue = value
  }

  /** 输入事件已从 DOM 读出新值：记下它，草稿回写时不再重绘打断光标。 */
  function markEditorValue(value: string) {
    lastEditorValue = value
  }

  function editorSelection() {
    const editor = getElement()
    const selection = window.getSelection()
    if (!editor || !selection?.rangeCount) return null
    const range = selection.getRangeAt(0)
    if (
      !editor.contains(range.startContainer) ||
      !editor.contains(range.endContainer)
    )
      return null
    const start =
      offsetInsideNode(editor, range.startContainer, range.startOffset) ?? 0
    const end =
      offsetInsideNode(editor, range.endContainer, range.endOffset) ?? start
    return { start, end }
  }

  /** 拖放落点换成编辑器偏移；取不到（落在 chip 外沿、编辑器之外等）时返回 null。 */
  function editorOffsetAtPoint(x: number, y: number): number | null {
    const editor = getElement()
    const range = editor ? document.caretRangeFromPoint?.(x, y) : null
    if (!editor || !range || !editor.contains(range.startContainer)) return null
    return offsetInsideNode(editor, range.startContainer, range.startOffset)
  }

  function setEditorSelection(offset: number) {
    const editor = getElement()
    if (!editor) return
    const position = domPositionAtOffset(editor, offset)
    const range = document.createRange()
    range.setStart(position.node, position.offset)
    range.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }

  function setEditorRange(start: number, end: number) {
    const editor = getElement()
    if (!editor) return
    const range = document.createRange()
    const startPosition = domPositionAtOffset(editor, start)
    const endPosition = domPositionAtOffset(editor, end)
    range.setStart(startPosition.node, startPosition.offset)
    range.setEnd(endPosition.node, endPosition.offset)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }

  function focusTextareaAt(cursor: number) {
    const editor = getElement()
    if (!editor) return
    renderEditor(getText())
    editor.focus({ preventScroll: true })
    setEditorSelection(cursor)
  }

  function resetHeight() {
    renderEditor('')
  }

  return {
    serializeEditor,
    renderEditor,
    markEditorValue,
    editorSelection,
    editorOffsetAtPoint,
    setEditorSelection,
    setEditorRange,
    focusTextareaAt,
    resetHeight,
    isCaretAtVisualEdge(direction: 'up' | 'down', value: string, offset: number) {
      const editor = getElement()
      return editor ? isCaretAtVisualEdge(editor, direction, value, offset) : true
    },
    sync(value: string) {
      if (value !== lastEditorValue) renderEditor(value)
    },
  }
}
export type ComposerEditor = ReturnType<typeof createComposerEditor>
