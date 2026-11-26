// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ChatFeatures } from '@/components/react/chat/context'
import { MessageList } from '@/components/react/chat/MessageList'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { createMessageReference } from '@/lib/chat-reference'
import { chatTurnId } from '@/services/chat.service'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'
import type { Message } from '@/types'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const disposers: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose(); vi.unstubAllGlobals() })
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('CSS', {})
  const f = applicationFixture(), app = createApplication(f.services); await app.ready
  await app.foundation.preferences.setLocale('en-US')
  app.browserRuntime.setLayer(document.createElement('div'))
  f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { model: { providerName: 'p', model: 'm' } })], sideChats: [] })
  app.workspace.selectSession('a'); await app.chat.ensureHistory('a')
  const ref = createMessageReference({ messageId: 'a1', role: 'assistant', content: 'prior quote' })
  const messages: Message[] = [{ id: 'u1', role: 'user', content: 'earlier' }, { id: 'a1', role: 'assistant', content: 'prior quote' }, { id: 'u2', role: 'user', content: 'original user', references: [ref] }, { id: 'a2', role: 'assistant', content: 'last answer' }].map(m => ({ ...m, createdAt: 1, sessionId: 'a', turnId: chatTurnId('a', m.id.endsWith('1') ? 1 : 2), status: 'done' }))
  app.workspace.updateMessages('a', () => messages); app.composer.setText('a', 'keep main')
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), element = document.createElement('div'); document.body.append(element); const root = createRoot(element)
  await act(async () => root.render(createElement(StrictMode, null, createElement(ApplicationProvider, { application: app }, createElement(CoreMessagesProvider, { messages: app.foundation.messages }, createElement(TooltipProvider, null, createElement(ChatFeatures, { host: features }, createElement(MessageList))))))))
  disposers.push(async () => { await act(async () => root.unmount()); features.dispose(); registry.dispose(); app.dispose(); element.remove() })
  return { ...f, app, element, ref }
}
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === name || node.getAttribute('aria-label') === name)!
/** 编辑卡用 mention 编辑器（contenteditable）：换掉正文、光标放到末尾再派发 input，模拟打字。 */
function fill(node: HTMLElement, value: string) {
  node.textContent = value
  const range = document.createRange(); range.setStart(node.firstChild!, value.length); range.collapse(true)
  getSelection()!.removeAllRanges(); getSelection()!.addRange(range)
  node.dispatchEvent(new Event('input', { bubbles: true }))
}
const editor = (root: ParentNode, label = 'Edit message') => root.querySelector<HTMLElement>(`[role="textbox"][aria-label="${label}"]`)!

it('最后一条用户消息展开独立卡片，正文/引用评论只改副本；取消保留原文和主草稿', async () => {
  const f = await fixture()
  const scrollHost = f.element.querySelector<HTMLElement>('[data-chat-message-list]')!
  expect(scrollHost.tabIndex).toBe(-1)
  expect(scrollHost.className).toContain('outline-none')
  expect(document.querySelectorAll('[aria-label="Edit message"]')).toHaveLength(1)
  expect(document.querySelectorAll('[aria-label="Fork from this response"]')).toHaveLength(2)
  // 已发送消息的引用收成只读的编号批注芯片。
  expect(button('1 reference')).toBeDefined()
  await act(async () => button('Edit message').click())
  const card = document.querySelector('[data-message-edit="u2"]')!
  await act(async () => fill(editor(card), 'changed user'))
  // 编辑卡里同一组芯片可删除；批注评论经评论卡写入编辑副本。
  expect(card.querySelector('[aria-label="1 reference"]')).not.toBeNull()
  expect(card.querySelector('[aria-label="Remove all references"]')).not.toBeNull()
  await act(async () => f.app.threads.editAnnotation('a', f.ref.id))
  expect(f.app.threads.store.getState().annotationRequest?.referenceId).toBe(f.ref.id)
  await act(async () => f.app.threads.commentReference('a', f.ref.id, 'changed comment'))
  expect(f.app.threads.editFor('a')?.draft.references[0]?.comment).toBe('changed comment')
  expect(f.app.workspace.messages.get('a').find(m => m.id === 'u2')?.references?.[0]?.comment).toBeUndefined()
  await act(async () => button('Cancel').click())
  expect(document.querySelector('[data-message-edit]')).toBeNull()
  expect(f.app.workspace.drafts.get('a').draft).toBe('keep main')
  expect(f.app.workspace.messages.get('a').find(m => m.id === 'u2')?.content).toBe('original user')
})

it('回车换行、IME 不发送，Mod+Enter 提交；失败保留编辑文本，并可即时切换中英文操作文案', async () => {
  const f = await fixture(); await act(async () => button('Edit message').click())
  const input = editor(document)
  await act(async () => fill(input, 'retry edit'))
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })))
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  expect(f.services.chat.forkSession).not.toHaveBeenCalled()
  f.services.chat.forkSession.mockRejectedValueOnce(new Error('fork unavailable'))
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })))
  expect(f.services.chat.forkSession).toHaveBeenCalledTimes(1)
  expect(f.app.threads.editFor('a')?.draft.content).toBe('retry edit')
  f.services.chat.forkSession.mockRejectedValueOnce(new Error('fork unavailable'))
  await act(async () => button('Send').click())
  expect(f.services.chat.forkSession).toHaveBeenCalledTimes(2)
  expect(input.textContent).toBe('retry edit')
  await act(async () => f.app.foundation.preferences.setLocale('zh-CN'))
  expect(button('发送').disabled).toBe(false)
  expect(document.documentElement.lang).toBe('zh-CN')
  expect(document.querySelector('[role="textbox"][aria-label="编辑消息"]')).not.toBeNull()
})

it('接替后的发送门禁失败时，编辑卡在新会话保留，可取消且不覆盖新主草稿', async () => {
  const f = await fixture(); await act(async () => button('Edit message').click())
  f.services.chat.forkSession.mockImplementationOnce(async () => {
    f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('new', { model: { providerName: 'p', model: 'm' } })], sideChats: [] }); return 'new'
  })
  // 接替归档收尾时目录推送撤下该模型：接替成功但尚未创建输入气泡。
  f.services.session.archive.mockImplementationOnce(async () => { f.events.models.emit({ providers: [], defaultSelection: { providerName: '', model: '' } }) })
  await act(async () => button('Send').click())
  expect(f.app.workspace.store.getState().currentSessionId).toBe('new')
  expect(document.querySelector('[data-message-edit="u2"]')).not.toBeNull()
  expect(f.app.workspace.drafts.get('new').draft).toBe('keep main')
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  await act(async () => button('Cancel').click())
  expect(f.app.workspace.drafts.get('new').draft).toBe('keep main')
})

it('接替在等目标阶段失败：旧会话跑完后发送按钮恢复，点一次只发一次，输入不丢', async () => {
  const f = await fixture(), hostRun = deferred<void>(); await act(async () => button('Edit message').click())
  await act(async () => fill(editor(document.querySelector('[data-message-edit="u2"]')!), 'keep me'))
  f.services.chat.followSession.mockImplementationOnce(async function* () { await hostRun.promise })
  // 分叉回包先到、目录后到：接替已经开始等目标时，旧会话跑起来了。
  f.services.chat.forkSession.mockImplementationOnce(async () => {
    setTimeout(() => {
      f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { model: { providerName: 'p', model: 'm' } }), hostSession('new', { model: { providerName: 'p', model: 'm' } })], sideChats: [] })
      f.events.running.emit('a')
    }, 0)
    return 'new'
  })
  await act(async () => { button('Send').click(); await vi.waitFor(() => expect(f.app.foundation.notices.store.getState().notice).not.toBeNull()) })
  expect(editor(document.querySelector('[data-message-edit="u2"]')!).textContent).toBe('keep me')
  expect(button('Send').disabled).toBe(true)
  await act(async () => { hostRun.resolve(); await vi.waitFor(() => expect(f.app.chat.store.getState().sessions.get('a')?.running).toBe(false)) })
  expect(button('Send').disabled).toBe(false)
  await act(async () => { button('Send').click(); await vi.waitFor(() => expect(f.services.chat.streamMessage).toHaveBeenCalled()) })
  expect(f.services.chat.forkSession).toHaveBeenCalledTimes(1)
  expect(f.services.chat.streamMessage).toHaveBeenCalledTimes(1)
  expect(f.services.chat.streamMessage.mock.calls[0]![0]).toMatchObject({ sessionId: 'new', content: 'keep me' })
})
