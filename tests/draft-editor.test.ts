// @vitest-environment jsdom
import { deleteCharForward, redo, undo } from '@codemirror/commands'
import { EditorState } from '@codemirror/state'
import { EditorView, runScopeHandlers } from '@codemirror/view'
import { afterEach, expect, it } from 'vitest'
import { caretOnEdgeLine, draftEditing, draftText, followDraft, wordAt } from '@/lib/draft-editor'
import './helpers/no-layout'

const views: EditorView[] = []
afterEach(() => { for (const view of views.splice(0)) view.destroy() })
const fresh = (doc: string) => EditorState.create({ doc, selection: { anchor: doc.length }, extensions: draftEditing })
function open(doc: string, at = doc.length) {
  const view = new EditorView({ state: fresh(doc) })
  views.push(view)
  view.dispatch({ selection: { anchor: at } })
  return view
}
const press = (view: EditorView, key: string, init: KeyboardEventInit = {}) => runScopeHandlers(view, new KeyboardEvent('keydown', { key, ...init }), 'editor')
const chip = '[@文档](plugin://documents@builtin)'

it('芯片作为一个整体删除，撤销后原样回来，重做再删掉', () => {
  const view = open(`看 ${chip} 里`, 2 + chip.length)
  expect(view.contentDOM.querySelector('.plugin-mention-chip')?.textContent).toBe('@文档')
  expect(press(view, 'Backspace')).toBe(true)
  expect(draftText(view.state)).toBe('看  里')
  undo(view)
  expect(draftText(view.state)).toBe(`看 ${chip} 里`)
  redo(view)
  expect(draftText(view.state)).toBe('看  里')
  undo(view)
  view.dispatch({ selection: { anchor: 2 } })
  deleteCharForward(view)
  expect(draftText(view.state)).toBe('看  里')
})

it.each([['Backspace', '看 '], ['ArrowLeft', `看 ${chip} `]] as const)('按词移动、按词删除（%s）把芯片当一个词；旁边不是芯片时交给浏览器', (key, left) => {
  // 测试环境按非 Mac 的快捷键算
  const view = open(`看 ${chip} `)
  expect(press(view, key, { ctrlKey: true })).toBe(true)
  expect([draftText(view.state), view.state.selection.main.head]).toEqual([left, 2])
  expect(press(view, key, { ctrlKey: true })).toBe(false)
})

it('普通退格只删一个字符，行首的空格也一样', () => {
  const view = open('    ')
  press(view, 'Backspace')
  expect(draftText(view.state)).toBe('   ')
})

it('没发成的接在末尾：光标、撤销都不受影响；换成另一份内容时从头开始，光标在末尾', () => {
  const view = open('')
  view.dispatch({ changes: { from: 0, insert: '接着写' }, selection: { anchor: 2 }, userEvent: 'input.type' })
  followDraft(view, '接着写\n接回来的', fresh)
  expect([draftText(view.state), view.state.selection.main.head]).toEqual(['接着写\n接回来的', 2])
  undo(view)
  // 撤销的是自己打的字，接回来的不会因此丢掉
  expect(draftText(view.state)).toBe('\n接回来的')
  followDraft(view, '历史里的一条', fresh)
  expect([draftText(view.state), view.state.selection.main.head]).toEqual(['历史里的一条', 6])
  expect(undo(view)).toBe(false)
})

it('不换行空格算普通空格，位置不变', () => {
  expect(draftText(EditorState.create({ doc: '/compact\u00A0重点' }))).toBe('/compact 重点')
})

it('按词典切中文词，不把一整串汉字当成一个词', () => {
  const state = EditorState.create({ doc: '第一行\n分析季度报告' }), { from, to } = wordAt(state, 7)
  expect(state.sliceDoc(from, to)).toBe('季度')
  expect(wordAt(EditorState.create({ doc: '' }), 0)).toEqual({ from: 0, to: 0 })
})

it('只有光标在第一行（最后一行）时，↑（↓）才离开编辑区；选着文字时不算', () => {
  const view = open('一\n二\n三', 2)
  expect([caretOnEdgeLine(view, 'up'), caretOnEdgeLine(view, 'down')]).toEqual([false, false])
  view.dispatch({ selection: { anchor: 0 } })
  expect([caretOnEdgeLine(view, 'up'), caretOnEdgeLine(view, 'down')]).toEqual([true, false])
  view.dispatch({ selection: { anchor: 5 } })
  expect([caretOnEdgeLine(view, 'up'), caretOnEdgeLine(view, 'down')]).toEqual([false, true])
  view.dispatch({ selection: { anchor: 0, head: 5 } })
  expect([caretOnEdgeLine(view, 'up'), caretOnEdgeLine(view, 'down')]).toEqual([false, false])
})
