// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppChat } from '@ftai/plugin-sdk/app'
import { useChat, Button } from '@/public-api'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { Workspace } from '@/components/react/chat/Workspace'
import { chatTurnId } from '@/services/chat.service'
import { applicationFixture, approval, deferred, hostSession, question } from './helpers/react-application'

vi.mock('@/services', () => ({ persistenceService: { get: vi.fn(), set: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const menuRenders = vi.hoisted(() => ({ count: 0 }))
vi.mock('@/components/react/ui/DropdownMenu', async importOriginal => {
  const actual = await importOriginal<typeof import('@/components/react/ui/DropdownMenu')>(), React = await import('react')
  return { ...actual, DropdownMenuItem: React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof actual.DropdownMenuItem>>((props, ref) => {
    menuRenders.count++
    return React.createElement(actual.DropdownMenuItem, { ...props, ref })
  }) }
})
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of cleanups.splice(0)) await fn(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} }); vi.stubGlobal('CSS', {})
  const f = applicationFixture(), app = createApplication(f.services); await app.ready; await app.foundation.preferences.setLocale('en-US')
  const main = ['a', 'b'].map(id => hostSession(id, { model: { providerName: 'p', model: 'm' }, permissionMode: 'request' }))
  f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
  f.events.sessions.emit({ ready: true, sessions: main, sideChats: [] }); app.workspace.selectSession('a'); await app.chat.ensureHistory('a')
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), shell = createShell(app, features)
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element)
  let api: AppChat
  const Header = () => { api = useChat(); return createElement(Button, { 'data-sdk-header': true, variant: 'ghost', size: 'xs', onClick: () => api.openSession('b') }, api.sessionId) }
  const remove = registry.register({ id: 'proof', name: () => 'Proof', description: () => '', chatHeader: Header,
    markdownBlocks: [{ lang: 'proof', parse: value => value || null, component: ({ data }) => createElement('span', { 'data-proof-block': true }, data) }],
    sessionDriver: { drives: id => id === 'external' },
  })
  const render = async (active = true) => act(async () => root.render(createElement(StrictMode, null, createElement(ApplicationProvider, { application: app }, createElement(CoreMessagesProvider, { messages: app.foundation.messages }, createElement(TooltipProvider, null, createElement(Workspace, { application: app, features, active })))))))
  features.start(); await render()
  cleanups.push(async () => { await act(async () => root.unmount()); shell.dispose(); features.dispose(); registry.dispose(); app.dispose(); element.remove() })
  return { ...f, app, registry, features, shell, element, render, main, remove, api: () => api! }
}

it('长流不重建打开的工具菜单，实际设置与语言变化仍即时刷新', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  const add = [...f.element.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === t('chat.composer.addContent'))!
  expect(add).toBeDefined()
  await act(async () => add.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })))
  expect(document.querySelector('[role="menu"]')).not.toBeNull()
  menuRenders.count = 0
  for (let index = 0; index < 60; index++) await act(async () => f.app.workspace.updateMessages('a', () => [{
    id: 'stream', sessionId: 'a', role: 'assistant', content: 'chunk '.repeat(index + 1), createdAt: 1, status: 'streaming',
  }]))
  expect(menuRenders.count).toBe(0)
  expect(document.querySelector('[role="menu"]')).not.toBeNull()
  await act(async () => f.app.workspace.setPermission('a', 'full'))
  expect(menuRenders.count).toBeGreaterThan(0)
  expect(f.app.workspace.getSession('a')?.permissionMode).toBe('full')
  await act(async () => f.app.foundation.preferences.setLocale('zh-CN'))
  expect(document.querySelector('[role="menu"]')?.textContent).toContain(t('chat.composer.attachFile'))
})

it('标题插槽通过公开 SDK 跟随主会话；撤销卸载旧 hook，代码块回退原文，旧代操作不能发送或导航', async () => {
  const f = await fixture(), previous = f.api()
  await act(async () => f.app.workspace.updateMessages('a', () => [{ id: 'answer', sessionId: 'a', role: 'assistant', content: '```proof\nprivate block\n```', createdAt: 1, status: 'done' }]))
  // Markdown 含异步解析；act 只排空已调度的更新，不能把动态加载尚未完成误判为插槽缺失。
  await vi.waitFor(async () => { await act(async () => {}); expect(f.element.querySelector('[data-proof-block]')?.textContent).toBe('private block\n') })
  expect(f.api()).toMatchObject({ sessionId: 'a', hostSessionId: 'a' }); expect(Object.keys(f.api()).sort()).toEqual(['hostSessionId', 'openSession', 'sendMessage', 'sessionId'])
  await act(async () => f.element.querySelector<HTMLButtonElement>('[data-sdk-header]')!.click())
  expect(f.api().sessionId).toBe('b'); expect(f.element.querySelector('[data-sdk-header]')?.textContent).toBe('b')
  await act(async () => f.app.chatNavigation.openSession('a'))
  await act(async () => f.remove())
  expect(f.element.querySelector('[data-sdk-header]')).toBeNull(); expect(f.element.querySelector('[data-proof-block]')).toBeNull()
  expect(f.element.textContent).toContain('private block')
  expect(previous.openSession('b')).toBe(false); expect(await previous.sendMessage('a', 'late')).toBe(false)
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  const removeNext = f.registry.register({ id: 'proof', name: () => '', description: () => '', chatHeader: () => createElement('span', { 'data-next-generation': true }, useChat().sessionId) })
  await act(async () => f.render()); expect(f.element.querySelector('[data-next-generation]')?.textContent).toBe('a')
  f.remove(); expect(f.registry.store.getState().registrations).toHaveLength(1)
  await act(async () => removeNext())
})

it('SDK 独立文本输入复用执行器/历史/占用门禁，按显式目标发送并保留两个会话草稿；不重复提交', async () => {
  const f = await fixture(), stream = deferred<void>()
  await act(async () => { f.app.composer.setText('a', 'draft a'); f.app.composer.setText('b', 'draft b') })
  expect(await f.api().sendMessage('a', 'blocked executor')).toBe(false)
  await act(async () => f.app.browserRuntime.setLayer(document.createElement('div')))
  await vi.waitFor(() => expect(f.app.browserTools.store.getState().executorReady).toBe(true))
  expect(await f.api().sendMessage('b', 'blocked history')).toBe(false)
  await act(async () => f.app.chat.ensureHistory('b'))
  const lease = f.app.workspace.acquireOperation('b')!; expect(await f.api().sendMessage('b', 'blocked lease')).toBe(false); lease()
  const accepted = deferred<void>()
  f.services.chat.streamMessage.mockImplementation(async function* (request) {
    await accepted.promise
    await request.onAccepted?.({ turnId: chatTurnId(request.sessionId, 1) })
    yield { type: 'turn-started', turnId: chatTurnId(request.sessionId, 1), operation: 'turn' }
    yield { type: 'text-delta', delta: 'sdk answer' }
    await stream.promise
    yield { type: 'done', messageId: 'answer' }
  })
  let pending!: Promise<boolean>
  await act(async () => { pending = f.api().sendMessage('b', 'explicit b') })
  expect(await f.api().sendMessage('b', 'duplicate')).toBe(false)
  expect(f.services.chat.streamMessage).toHaveBeenCalledTimes(1)
  expect(f.services.chat.streamMessage.mock.calls[0][0]).toMatchObject({ sessionId: 'b', content: 'explicit b', attachments: [], references: [], reviewComments: [] })
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  await act(async () => { accepted.resolve(); stream.resolve(); await pending })
  expect(await pending).toBe(true)
  expect(f.app.workspace.drafts.get('a').draft).toBe('draft a'); expect(f.app.workspace.drafts.get('b').draft).toBe('draft b')
  expect(f.app.workspace.messages.get('a')).toHaveLength(0)
  expect(f.app.workspace.messages.get('b').some(message => message.content === 'sdk answer')).toBe(true)
  expect(await f.api().sendMessage('missing', 'bad target')).toBe(false); expect(await f.api().sendMessage('a', ' ')).toBe(false)
  await act(async () => f.events.sessions.emit({ ready: true, sessions: f.main.map(session => ({ ...session, archived: session.id === 'b' })), sideChats: [] }))
  expect(await f.api().sendMessage('b', 'archived')).toBe(false)
  expect(f.services.chat.streamMessage).toHaveBeenCalledTimes(1)
})

it('真实注册的会话驱动端保留外部提问，撤销后新请求恢复空答回退，不暴露或启动第二套状态', async () => {
  const f = await fixture()
  await act(async () => f.events.interaction.emit(question('external-1', 'external')))
  expect(f.app.interactions.store.getState().requests.map(request => request.id)).toContain('external-1')
  expect(f.services.chat.answerQuestion).not.toHaveBeenCalled()
  await act(async () => f.remove())
  await act(async () => f.events.interaction.emit(question('external-2', 'external')))
  expect(f.services.chat.answerQuestion).toHaveBeenCalledWith('external-2', null)
  expect(f.app.interactions.store.getState().requests.map(request => request.id)).not.toContain('external-2')
})

it('全局 Enter 只批准最近聚焦聊天列；隐藏设置、IME、模态和控件按键均不能批准背后的卡片', async () => {
  const f = await fixture()
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{ width: 100, height: 100 }] as unknown as DOMRectList)
  f.services.chat.forkSideChat.mockImplementation(async () => { f.events.sessions.emit({ ready: true, sessions: f.main, sideChats: [hostSession('side', { permissionMode: 'request' })] }); return 'side' })
  await act(async () => f.app.sideChats.open('a'))
  await act(async () => { f.events.interaction.emit(approval('main', 'a')); f.events.interaction.emit(approval('side', 'side')) })
  const side = f.element.querySelector<HTMLElement>('[data-side-chat-panel]')!, main = f.element.querySelector<HTMLElement>('[data-chat-main]')!
  await act(async () => side.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  const key = (target: EventTarget = window, options: KeyboardEventInit = {}) => target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }))
  await act(async () => key(window, { isComposing: true })); expect(f.services.chat.respondApproval).not.toHaveBeenCalled()
  await act(async () => key(side.querySelector('button')!)); expect(f.services.chat.respondApproval).not.toHaveBeenCalled()
  const dialog = document.createElement('div'); dialog.role = 'dialog'; dialog.setAttribute('aria-modal', 'true'); document.body.append(dialog)
  await act(async () => key()); expect(f.services.chat.respondApproval).not.toHaveBeenCalled(); dialog.remove()
  await f.render(false); await act(async () => key()); expect(f.services.chat.respondApproval).not.toHaveBeenCalled()
  await f.render(); await act(async () => key())
  expect(f.services.chat.respondApproval).toHaveBeenCalledExactlyOnceWith('side', 'accept', undefined)
  await act(async () => main.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  await act(async () => key()); expect(f.services.chat.respondApproval.mock.calls.map(call => call[0])).toEqual(['side', 'main'])
})

it('斜杠菜单显示命令标题，运行中只列可排队的命令；待交互时交互卡片替换输入框卡片', async () => {
  const f = await fixture(), t = f.app.foundation.messages.t
  // jsdom 没有 scrollIntoView；浮层打开时会把高亮项滚进可见区。
  const scroll = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = () => {}
  cleanups.push(async () => { HTMLElement.prototype.scrollIntoView = scroll })
  const main = () => f.element.querySelector<HTMLElement>('[data-chat-main]')!
  const editor = main().querySelector<HTMLElement>('[data-composer-editor]')!
  async function slash() {
    await act(async () => f.app.composer.setText('a', '/'))
    await act(async () => {
      editor.focus()
      const text = editor.firstChild ?? editor
      document.getSelection()!.collapse(text, text === editor ? editor.childNodes.length : 1)
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: '/', bubbles: true }))
    })
    return [...main().querySelectorAll('[role="option"]')].map(option => option.textContent)
  }
  const idle = await slash()
  expect(idle.some(text => text?.startsWith(t('chat.composer.goalCommandTitle')))).toBe(true)
  expect(idle.some(text => text?.startsWith('/goal'))).toBe(false)
  await act(async () => f.app.chat.store.setState(state => ({ sessions: new Map(state.sessions).set('a', { ...state.sessions.get('a')!, running: true }) })))
  const running = await slash()
  expect(running.some(text => text?.startsWith(t('chat.composer.goalCommandTitle')))).toBe(false)
  expect(running.some(text => text?.startsWith(t('chat.composer.mcpTitle')))).toBe(true)
  await act(async () => f.events.interaction.emit(approval('main', 'a')))
  expect(main().querySelector('[data-composer-editor]')).toBeNull()
  expect(main().querySelector('[role="listbox"]')).toBeNull()
  expect(main().querySelector('.react-agent-interactions')).not.toBeNull()
})
