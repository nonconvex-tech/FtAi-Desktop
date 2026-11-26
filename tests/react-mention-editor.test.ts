// @vitest-environment jsdom
import { act, createElement as h, useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { PackEntry } from '@/services/plugin.service'
import { MentionEditor } from '@/components/react/chat/MentionEditor'
import { renderFixture } from './helpers/react-render'
import { applicationFixture, hostSession } from './helpers/react-application'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })
const pack = (id: string, displayName: string, patch: Partial<PackEntry> = {}): PackEntry => ({ id, name: id.split('@')[0], namespace: 'builtin', version: '1', displayName, builtin: true, enabled: true, path: '/packs/' + id, apps: [], hooks: [], ...patch })

async function fixture(initial: string) {
  const base = applicationFixture()
  base.services.composer.packs.list.mockResolvedValue([pack('alpha@builtin', 'Alpha', { description: '第一个' }), pack('beta@builtin', 'Beta'), pack('off@builtin', 'Off', { enabled: false })])
  const f = await renderFixture(base); cleanup.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
  await act(async () => f.app.composer.activate('a'))
  await vi.waitFor(() => expect(f.app.composer.store.getState().packs).toHaveLength(3))
  const values: string[] = [], keys = vi.fn()
  function Harness() {
    const [value, setValue] = useState(initial)
    return h(MentionEditor, { value, onChange: next => { values.push(next); setValue(next) }, onKeyDown: event => keys(event.key) })
  }
  await f.render(h(Harness))
  const editor = f.el.querySelector<HTMLElement>('[role="textbox"]')!
  return { ...f, editor, values, keys }
}
/** 把正文换成纯文本并把光标放到末尾，再派发 input，模拟用户打字。 */
async function type(editor: HTMLElement, text: string) {
  await act(async () => {
    editor.textContent = text
    const range = document.createRange()
    range.setStart(editor.firstChild!, text.length); range.collapse(true)
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range)
    editor.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const press = (editor: HTMLElement, key: string) => act(async () => { editor.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })

it('输入 @ 打开插件联想：只列已启用的能力包并按查询词过滤，回车插成插件 chip', async () => {
  const f = await fixture('')
  await type(f.editor, '看看 @')
  const options = () => [...f.el.querySelectorAll<HTMLElement>('[role="option"]')]
  expect(f.el.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe('能力包')
  expect(options().map(option => option.textContent)).toEqual(['Alpha第一个', 'Betabeta@builtin'])
  expect(options()[0].getAttribute('aria-selected')).toBe('true')
  await type(f.editor, '看看 @be')
  expect(options().map(option => option.textContent)).toEqual(['Betabeta@builtin'])
  await press(f.editor, 'Enter')
  expect(f.values[f.values.length - 1]).toBe('看看 [@Beta](plugin://beta@builtin) ')
  expect(f.el.querySelector('[role="listbox"]')).toBeNull()
  expect(f.editor.querySelector('[data-editor-token]')?.textContent).toContain('Beta')
  // 联想没开时按键交给调用方。
  expect(f.keys).not.toHaveBeenCalled()
  await press(f.editor, 'Enter')
  expect(f.keys).toHaveBeenCalledWith('Enter')
})

it('联想开着时 Esc 只收起联想，不交给调用方；没有匹配时给空态', async () => {
  const f = await fixture('')
  await type(f.editor, '@zzz')
  expect(f.el.querySelector('[role="listbox"]')?.textContent).toBe('没有匹配的已启用能力包')
  await press(f.editor, 'Escape')
  expect(f.el.querySelector('[role="listbox"]')).toBeNull()
  expect(f.keys).not.toHaveBeenCalled()
  await press(f.editor, 'Escape')
  expect(f.keys).toHaveBeenCalledWith('Escape')
})

it('已有正文里的插件提及按 chip 渲染，序列化回原文', async () => {
  const f = await fixture('用 [@Alpha](plugin://alpha@builtin) 处理')
  expect(f.editor.querySelector('[data-editor-token]')?.textContent).toContain('Alpha')
  await act(async () => { f.editor.dispatchEvent(new Event('input', { bubbles: true })) })
  expect(f.values[f.values.length - 1]).toBe('用 [@Alpha](plugin://alpha@builtin) 处理')
})
