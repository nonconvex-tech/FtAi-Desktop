// Intl.Segmenter 的类型只有这里用
/// <reference lib="es2022.intl" />
import {
  cursorGroupLeft,
  cursorGroupRight,
  deleteCharBackwardStrict,
  deleteGroupBackward,
  deleteGroupForward,
  history,
  historyKeymap,
  insertNewline,
  redo,
  standardKeymap,
} from '@codemirror/commands'
import { EditorSelection, EditorState, Transaction, type Extension } from '@codemirror/state'
import { Decoration, EditorView, keymap, ViewPlugin, WidgetType, type Command, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { markdownLinkIconHtml, parseMarkdownEditorTokens, skillChipIconHtml, type MarkdownEditorToken } from '@/lib/markdown-links'

/*
 * 正文编辑区用 CodeMirror 的纯文本模型：文档就是草稿的 Markdown 原文，提及、Skill 与链接只是把那段原文画成芯片。
 * 光标、删除、撤销、剪切和拖动都按原文算，芯片作为一个整体进出；复制出去的也是原文，贴回来还是芯片。
 */

type ChipToken = Exclude<MarkdownEditorToken, { type: 'text' }>

/** 提及（插件、数据、会话）是 `@名字`，前缀已经说明身份，不加图标；Skill 与链接带图标。 */
function chipElement(token: ChipToken): HTMLElement {
  const element = document.createElement(token.type === 'link' ? 'a' : 'span')
  if (token.type === 'link') {
    element.setAttribute('href', '#')
    element.className = 'markdown-resource-link soft-ring focus-visible:soft-ring-active'
    element.dataset.resourceHref = token.href
    element.innerHTML = markdownLinkIconHtml(token.href)
    element.append(token.label)
  } else if (token.type === 'skill') {
    element.className = 'skill-composer-chip'
    element.innerHTML = skillChipIconHtml()
    const label = document.createElement('span')
    label.className = 'skill-composer-chip-label'
    label.textContent = token.label
    element.append(label)
  } else {
    element.className = 'plugin-mention-chip'
    element.textContent = `@${token.label}`
  }
  return element
}

class Chip extends WidgetType {
  constructor(readonly token: ChipToken) { super() }
  eq(other: Chip) { return other.token.serialized === this.token.serialized }
  toDOM() { return chipElement(this.token) }
  /** 点芯片照常落光标，打开链接由外层处理。 */
  ignoreEvent() { return false }
}

function chipsIn(state: EditorState): DecorationSet {
  const chips = []
  let from = 0
  for (const token of parseMarkdownEditorTokens(state.doc.toString())) {
    const to = from + (token.type === 'text' ? token.value : token.serialized).length
    if (token.type !== 'text') chips.push(Decoration.replace({ widget: new Chip(token) }).range(from, to))
    from = to
  }
  return Decoration.set(chips)
}

const chips = ViewPlugin.fromClass(class {
  chips: DecorationSet
  constructor(view: EditorView) { this.chips = chipsIn(view.state) }
  update(update: ViewUpdate) { if (update.docChanged) this.chips = chipsIn(update.state) }
}, {
  decorations: plugin => plugin.chips,
  provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.chips ?? Decoration.none),
})

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })

/** 位置所在的词；CodeMirror 自己把一整串汉字当成一个词，这里按词典切，和系统输入框一致。 */
export function wordAt(state: EditorState, pos: number): { from: number; to: number } {
  const line = state.doc.lineAt(pos), segment = segmenter.segment(line.text).containing(Math.min(pos - line.from, line.length - 1))
  return segment ? { from: line.from + segment.index, to: line.from + segment.index + segment.segment.length } : { from: pos, to: pos }
}

/** 双击选词，按住拖动时按词延长。 */
const selectByWord = EditorView.mouseSelectionStyle.of((view, start) => {
  if (start.button !== 0 || start.detail !== 2) return null
  const at = (event: MouseEvent) => wordAt(view.state, view.posAtCoords({ x: event.clientX, y: event.clientY }, false))
  let first = at(start)
  return {
    get(event) {
      const last = at(event)
      return last.from < first.from
        ? EditorSelection.single(first.to, last.from)
        : EditorSelection.single(first.from, Math.max(first.to, last.to))
    },
    update(update) {
      if (update.docChanged) first = { from: update.changes.mapPos(first.from), to: update.changes.mapPos(first.to) }
      return false
    },
  }
})

/** 按词移动、按词删除交给浏览器：它会切中文词，也带着各系统自己的习惯。它不认识芯片，下面单独处理。 */
const BY_WORD = new Set<Command | undefined>([cursorGroupLeft, cursorGroupRight, deleteGroupBackward, deleteGroupForward])

/** 光标往一个方向（隔着空格也算）紧挨着芯片时，把芯片当一个词：移动就跨过去，删除就整个删掉。 */
function chipAsWord(forward: boolean, act: 'move' | 'extend' | 'delete'): Command {
  return view => {
    const { anchor, head, empty } = view.state.selection.main, line = view.state.doc.lineAt(head)
    if (act === 'delete' && !empty) return false
    const gap = (forward ? /^[ \t]*/ : /[ \t]*$/).exec(forward ? line.text.slice(head - line.from) : line.text.slice(0, head - line.from))![0].length,
      near = forward ? head + gap : head - gap
    let far: number | null = null
    view.plugin(chips)?.chips.between(near, near, (from, to) => {
      if ((forward ? from : to) === near) far = forward ? to : from
    })
    if (far === null) return false
    view.dispatch(act === 'delete'
      ? { changes: { from: Math.min(head, far), to: Math.max(head, far) }, scrollIntoView: true, userEvent: 'delete' }
      : { selection: { anchor: act === 'extend' ? anchor : far, head: far }, scrollIntoView: true, userEvent: 'select' })
    return true
  }
}

/** 只留文字输入该有的样子：代码编辑器的字体、配色、行内边距和聚焦虚线都让开，尺寸由外层类名给。 */
const plain = EditorView.theme({
  '&': { minHeight: 'inherit', maxHeight: 'inherit', color: 'inherit', background: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { minHeight: 'inherit', maxHeight: 'inherit', overflowY: 'auto', overscrollBehavior: 'contain', fontFamily: 'inherit', lineHeight: 'inherit' },
  '.cm-content': { minHeight: 'inherit', padding: '0.75rem var(--draft-editor-inset) 0.25rem', caretColor: 'currentColor' },
  '.cm-line': { padding: '0' },
  '.cm-placeholder': { color: 'var(--text-tertiary)' },
})

export const draftEditing: Extension = [
  history(),
  chips,
  selectByWord,
  plain,
  EditorView.lineWrapping,
  // 什么都没选时不接管复制与剪切，CodeMirror 默认会带走整行
  EditorView.domEventHandlers({
    copy: (_, view) => view.state.selection.main.empty,
    cut: (_, view) => view.state.selection.main.empty,
  }),
  keymap.of([
    { key: 'Enter', run: insertNewline, shift: insertNewline },
    { key: 'Backspace', run: deleteCharBackwardStrict, shift: deleteCharBackwardStrict },
    { key: 'Mod-ArrowLeft', mac: 'Alt-ArrowLeft', run: chipAsWord(false, 'move'), shift: chipAsWord(false, 'extend') },
    { key: 'Mod-ArrowRight', mac: 'Alt-ArrowRight', run: chipAsWord(true, 'move'), shift: chipAsWord(true, 'extend') },
    { key: 'Mod-Backspace', mac: 'Alt-Backspace', run: chipAsWord(false, 'delete') },
    { key: 'Mod-Delete', mac: 'Alt-Delete', run: chipAsWord(true, 'delete') },
    // CodeMirror 在 Windows 上只认 Ctrl+Y，浏览器原来两个都认
    { key: 'Mod-Shift-z', run: redo, preventDefault: true },
    ...historyKeymap,
    ...standardKeymap.filter(binding => !BY_WORD.has(binding.run)),
  ]),
]

/** 编辑区里的草稿原文。不换行空格（网页里复制来的、Option+空格打出的）一律算普通空格。 */
export function draftText(state: EditorState): string {
  return state.doc.toString().replace(/\u00A0/g, ' ')
}

/**
 * 草稿在编辑区之外变了，让编辑区跟上。没发成又接回来的只会接在末尾，补上那几行就好：光标、撤销和正在组的字都不受影响。
 * 其余的（发走、翻历史、清掉命令）是换成了另一份内容，从头开始，光标在末尾。
 * @param fresh - 按给定正文新建一份编辑区状态。
 */
export function followDraft(view: EditorView, text: string, fresh: (text: string) => EditorState) {
  const current = draftText(view.state)
  if (text === current) return
  if (current && text.startsWith(`${current}\n`))
    view.dispatch({ changes: { from: view.state.doc.length, insert: text.slice(current.length) }, annotations: Transaction.addToHistory.of(false) })
  else view.setState(fresh(text))
}

/** 光标所在的显示行（含自动折行）是不是最上或最下一行；选着文字时不算。 */
export function caretOnEdgeLine(view: EditorView, direction: 'up' | 'down'): boolean {
  const { doc, selection: { main } } = view.state, edge = direction === 'up' ? 0 : doc.length
  if (!main.empty) return false
  if (main.head === edge) return true
  if (doc.lineAt(main.head).number !== doc.lineAt(edge).number) return false
  const caret = view.coordsAtPos(main.head, main.assoc || 1), limit = view.coordsAtPos(edge, direction === 'up' ? 1 : -1)
  if (!caret || !limit) return true
  const middle = (caret.top + caret.bottom) / 2
  return direction === 'up' ? middle < limit.bottom : middle > limit.top
}
