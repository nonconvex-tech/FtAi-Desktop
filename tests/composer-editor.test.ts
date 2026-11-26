// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import {
  createComposerEditor,
  isCaretAtVisualEdge,
  serializedCaretOffset,
} from '@/lib/composer-editor'
import { serializeSkillEditorToken } from '@/lib/markdown-links'

const restoreCallbacks: (() => void)[] = []
afterEach(() => {
  for (const restore of restoreCallbacks.splice(0)) restore()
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

function makeRect(top: number, bottom: number, width = 100): DOMRect {
  return {
    top,
    bottom,
    left: 0,
    right: width,
    x: 0,
    y: top,
    width,
    height: bottom - top,
    toJSON: () => ({}),
  } as DOMRect
}

function asRectList(rects: DOMRect[]): DOMRectList {
  return Object.assign([...rects], {
    item: (index: number) => rects[index] ?? null,
  }) as unknown as DOMRectList
}

/** 模拟固定列宽折行：与 Chromium 一致，在折行边界的折叠 Range 返回上一行尾与下一行首两个矩形。 */
function stubWrappedRects(
  editor: HTMLElement,
  wrapAt: number,
  options?: { line1Extra?: DOMRect[] },
) {
  const line1 = makeRect(23, 40)
  const line2 = makeRect(47, 64)
  const offsetOf = (container: Node, offset: number): number => {
    if (container === editor) {
      return offset === 0 ? 0 : (editor.textContent?.length ?? 0)
    }
    return offset
  }
  const descriptor = Object.getOwnPropertyDescriptor(
    Range.prototype,
    'getClientRects',
  )
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value(this: Range) {
      if (this.collapsed) {
        // 模拟 Chromium：折叠在元素边界上时 getClientRects 返回空列表。
        if (this.startContainer === editor) return asRectList([])
        const pos = offsetOf(this.startContainer, this.startOffset)
        if (pos === wrapAt) return asRectList([line1, line2])
        return asRectList([pos < wrapAt ? line1 : line2])
      }
      const start = offsetOf(this.startContainer, this.startOffset)
      const end = offsetOf(this.endContainer, this.endOffset)
      const rects: DOMRect[] = []
      if (start < wrapAt) {
        rects.push(line1, ...(options?.line1Extra ?? []))
      }
      if (end > wrapAt) rects.push(line2)
      return asRectList(rects)
    },
  })
  restoreCallbacks.push(() => {
    if (descriptor) {
      Object.defineProperty(Range.prototype, 'getClientRects', descriptor)
    } else {
      delete (Range.prototype as { getClientRects?: unknown }).getClientRects
    }
  })
}

it('软折行多行无换行符时按视觉行判定首末行：第 2 行按上键不误判为首行，第 1 行按下键不误判为末行', () => {
  const node = document.createElement('div')
  document.body.append(node)
  const value = '这是一段很长没有换行符但会自动折成两行的文本'
  const wrapAt = 12
  const editor = createComposerEditor(
    () => node,
    () => value,
  )
  editor.renderEditor(value)
  stubWrappedRects(node, wrapAt, {
    // 模拟同行内 chip 图标的 1px 基线差，不应被误判为跨视觉行。
    line1Extra: [makeRect(24, 40, 12), makeRect(23, 41, 80)],
  })

  // 第 1 视觉行中部：在首行、不在末行。
  editor.setEditorSelection(5)
  expect(isCaretAtVisualEdge(node, 'up', value, 5)).toBe(true)
  expect(isCaretAtVisualEdge(node, 'down', value, 5)).toBe(false)

  // 折行边界（第 2 视觉行行首）：向上应先回第 1 行，向下已是末行。
  editor.setEditorSelection(wrapAt)
  expect(isCaretAtVisualEdge(node, 'up', value, wrapAt)).toBe(false)
  expect(isCaretAtVisualEdge(node, 'down', value, wrapAt)).toBe(true)

  // 第 2 视觉行中部与末尾：向上不在首行，向下已在末行。
  editor.setEditorSelection(16)
  expect(isCaretAtVisualEdge(node, 'up', value, 16)).toBe(false)
  expect(isCaretAtVisualEdge(node, 'down', value, 16)).toBe(true)

  editor.setEditorSelection(value.length)
  expect(isCaretAtVisualEdge(node, 'up', value, value.length)).toBe(false)
  expect(isCaretAtVisualEdge(node, 'down', value, value.length)).toBe(true)

  // 折叠在元素节点末尾边界（caretRects 为空）时回退到前缀末矩形，仍能识别处于第 2 行。
  const endRange = document.createRange()
  endRange.setStart(node, node.childNodes.length)
  endRange.collapse(true)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(endRange)
  expect(isCaretAtVisualEdge(node, 'up', value, value.length)).toBe(false)

  // 文首按上键必在首行，文末按下键必在末行。
  editor.setEditorSelection(0)
  expect(isCaretAtVisualEdge(node, 'up', value, 0)).toBe(true)
  expect(isCaretAtVisualEdge(node, 'down', value, 0)).toBe(false)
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
