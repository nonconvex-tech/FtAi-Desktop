// @vitest-environment jsdom
import { redo, undo } from '@codemirror/commands'
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { EditorView } from '@codemirror/view'
import { Composer } from '@/components/react/chat/Composer'
import { MessageEditCard } from '@/components/react/chat/MessageEdit'
import { renderFixture, settleRender } from './helpers/react-render'
import { approval, deferred, hostSession } from './helpers/react-application'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.unstubAllGlobals() })

it('组字途中弹出审批卡，处理完后回车照常发送', async () => {
  const f = await renderFixture(); cleanup.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { permissionMode: 'request' })], sideChats: [] })
  f.app.workspace.selectSession('a')
  await f.app.chat.ensureHistory('a')
  f.app.composer.setText('a', '写到一半')
  const submit = vi.spyOn(f.app.composer, 'requestSubmit').mockReturnValue(false)
  await f.render(h(Composer, { session: f.app.workspace.getSession('a')! })); await settleRender()
  const editor = () => f.el.querySelector<HTMLElement>('[data-composer-editor]')
  await act(async () => { editor()!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })) })
  await act(async () => f.events.interaction.emit(approval('approval', 'a')))
  expect(editor()).toBeNull()
  await act(async () => f.app.interactions.dismissSession('a'))
  await act(async () => { editor()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
  expect(submit).toHaveBeenCalledWith('a')
  // 卡片带走了焦点，收起后还给输入框
  expect(document.activeElement).toBe(editor())
})

async function composer() {
  const f = await renderFixture(); cleanup.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
  f.app.workspace.selectSession('a')
  await f.app.chat.ensureHistory('a')
  await f.render(h(Composer, { session: f.app.workspace.getSession('a')! })); await settleRender()
  const editor = f.el.querySelector<HTMLElement>('[data-composer-editor]')!, view = EditorView.findFromDOM(editor)!
  const type = (text: string) => act(async () => view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.type' }))
  return { ...f, editor, view, type, draft: () => f.app.workspace.drafts.get('a').draft }
}

it('粘贴等剪贴板检查时接着打字：粘贴的文字与新打的字都在', async () => {
  const f = await composer(), checked = deferred<{ handled: boolean; notice: null }>()
  vi.spyOn(f.app.composer, 'clipboardAttachments').mockReturnValueOnce(checked.promise)
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.assign(paste, { clipboardData: { getData: () => '粘贴的\r\n两行', files: [] } })
  await act(async () => { f.editor.dispatchEvent(paste) })
  expect(paste.defaultPrevented).toBe(true)
  await f.type('抢先打的')
  checked.resolve({ handled: false, notice: null }); await settleRender()
  expect(f.draft()).toBe('抢先打的粘贴的\n两行')
})

it('Skill 随芯片进出草稿：放进芯片就带上，撤销去掉，重做补回', async () => {
  const f = await composer(), skill = { name: 'pdf', displayName: 'PDF', path: '/skills/pdf', scope: 'user', enabled: true, description: '' }
  f.app.composer.store.setState((state) => ({ skills: new Map(state.skills).set('a', { cwd: '', loading: false, failed: false, items: [skill] } as never) }))
  await f.type('用 [/PDF](skill://%2Fskills%2Fpdf) 看')
  expect(f.view.contentDOM.querySelector('.skill-composer-chip')?.textContent).toBe('PDF')
  expect(f.app.workspace.drafts.get('a').draftSkills?.map((item) => item.path)).toEqual(['/skills/pdf'])
  await act(async () => { undo(f.view) })
  expect(f.app.workspace.drafts.get('a')).toMatchObject({ draft: '', draftSkills: [] })
  await act(async () => { redo(f.view) })
  expect(f.app.workspace.drafts.get('a').draftSkills?.map((item) => item.path)).toEqual(['/skills/pdf'])
})

it('编辑已发消息时只改这条消息的草稿，主输入框不动；剪切带芯片的文字再贴回来，芯片还在', async () => {
  const f = await composer(), chip = '[@文档](plugin://documents@builtin)'
  f.app.composer.setText('a', '主框草稿')
  f.app.workspace.updateMessages('a', () => [
    { id: 'u', sessionId: 'a', role: 'user', content: `看 ${chip}`, createdAt: 1, status: 'done', turnId: 'a:1' },
    { id: 'm', sessionId: 'a', role: 'assistant', content: '好', createdAt: 2, status: 'done', turnId: 'a:1' },
  ])
  f.app.threads.beginEdit('a', 'u')
  await f.render(h(MessageEditCard, { sessionId: 'a' })); await settleRender()
  const editor = f.el.querySelector<HTMLElement>('[data-message-edit] [contenteditable]')!, view = EditorView.findFromDOM(editor)!
  expect(document.activeElement).toBe(editor)
  const board = new Map<string, string>(), clipboardData = { files: [], clearData: () => board.clear(), setData: (type: string, text: string) => { board.set(type, text) }, getData: (type: string) => board.get(type) ?? '' }
  const fire = (type: string) => act(async () => { editor.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clipboardData })) })
  await act(async () => { getSelection()!.selectAllChildren(editor); view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } }) })
  await fire('cut')
  expect([board.get('text/plain'), f.app.threads.draft('a')?.draft]).toEqual([`看 ${chip}`, ''])
  await fire('paste')
  expect(f.app.threads.draft('a')?.draft).toBe(`看 ${chip}`)
  expect(editor.querySelector('.plugin-mention-chip')?.textContent).toBe('@文档')
  expect(f.draft()).toBe('主框草稿')
})
