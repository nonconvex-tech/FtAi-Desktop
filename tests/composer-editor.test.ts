// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import {
  createComposerEditor,
  isCaretAtVisualEdge,
  serializedCaretOffset,
} from '@/lib/composer-editor'
import { serializeSkillEditorToken } from '@/lib/markdown-links'

afterEach(() => {
  document.body.replaceChildren()
  window.getSelection()?.removeAllRanges()
})
it('共用编辑器按序列化偏移跨越不可编辑 chip，重绘保持换行与复制文本完整', () => {
  const node = document.createElement('div')
  document.body.append(node)
  const value = '前\n' + serializeSkillEditorToken('Skill', '/skill') + '\n后'
  const editor = createComposerEditor(
    () => node,
    () => value,
  )
  editor.renderEditor(value)
  expect(editor.serializeEditor()).toBe(value)
  for (const offset of [0, 1, 2, value.length - 1, value.length]) {
    editor.setEditorSelection(offset)
    expect(editor.editorSelection()).toEqual({ start: offset, end: offset })
  }
  editor.setEditorRange(0, value.length)
  expect(editor.editorSelection()).toEqual({ start: 0, end: value.length })
  const chip = node.querySelector('[data-editor-token]')
  editor.markEditorValue(value)
  editor.sync(value)
  expect(node.querySelector('[data-editor-token]')).toBe(chip)
})
it('Chromium 块级换行可序列化并规范为扁平 br；空编辑器保留稳定光标节点', () => {
  const node = document.createElement('div')
  document.body.append(node)
  const editor = createComposerEditor(
    () => node,
    () => 'one\ntwo',
  )
  node.innerHTML = 'one<div>two</div>'
  const text = node.querySelector('div')!.firstChild!,
    range = document.createRange()
  range.setStart(text, 3)
  range.collapse(true)
  window.getSelection()?.addRange(range)
  expect(editor.serializeEditor()).toBe('one\ntwo')
  expect(serializedCaretOffset(node)).toBe(7)
  editor.renderEditor(editor.serializeEditor())
  expect(node.querySelector('div,p')).toBeNull()
  editor.renderEditor('')
  expect(node.querySelector('br')).not.toBeNull()
  expect(editor.serializeEditor()).toBe('')
})
it('无布局几何信息时退回硬换行逻辑行判定，空文本首末行均成立', () => {
  const node = document.createElement('div')
  document.body.append(node)
  const value = 'first\nsecond'
  const editor = createComposerEditor(
    () => node,
    () => value,
  )
  editor.renderEditor(value)

  editor.setEditorSelection(2)
  expect(isCaretAtVisualEdge(node, 'up', value, 2)).toBe(true)
  expect(isCaretAtVisualEdge(node, 'down', value, 2)).toBe(false)

  editor.setEditorSelection(8)
  expect(isCaretAtVisualEdge(node, 'up', value, 8)).toBe(false)
  expect(isCaretAtVisualEdge(node, 'down', value, 8)).toBe(true)

  editor.renderEditor('')
  expect(isCaretAtVisualEdge(node, 'up', '', 0)).toBe(true)
  expect(isCaretAtVisualEdge(node, 'down', '', 0)).toBe(true)
})
it('正文在别处变了：正打着字时光标留在原处，原来是空的就放到末尾', () => {
  const node = document.createElement('div')
  node.contentEditable = 'true'
  node.tabIndex = 0
  document.body.append(node)
  const editor = createComposerEditor(() => node, () => '')
  editor.renderEditor('')
  node.focus()
  editor.sync('接回来的')
  expect(editor.editorSelection()).toEqual({ start: 4, end: 4 })
  editor.renderEditor('接着写')
  editor.setEditorSelection(2)
  const typing = node.firstChild
  editor.sync('接着写\n接回来的')
  expect(editor.editorSelection()).toEqual({ start: 2, end: 2 })
  // 接在末尾的只追加：正在写的那个节点没换过，输入法的组字才不会断
  expect(node.firstChild).toBe(typing)
  expect(editor.serializeEditor()).toBe('接着写\n接回来的')
})
