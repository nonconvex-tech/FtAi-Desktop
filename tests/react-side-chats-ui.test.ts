// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { isUnread } from '@/lib/sidebar-sessions'
import type { SessionReadState } from '@/types'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { Workspace } from '@/components/react/chat/Workspace'
import { applicationFixture, approval, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const disposers: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose(); vi.unstubAllGlobals() })
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
  vi.stubGlobal('CSS', {})
  const f = applicationFixture(), app = createApplication(f.services); await app.ready; await app.foundation.preferences.setLocale('en-US')
  app.browserRuntime.setLayer(document.createElement('div'))
  f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
  const sides: string[] = [], readStates: Record<string, SessionReadState> = {}; let next = 0
  const emit = () => f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { model: { providerName: 'p', model: 'm' }, permissionMode: 'request' })], sideChats: sides.map(id => hostSession(id, { model: { providerName: 'p', model: 'm' }, permissionMode: 'request', ...(readStates[id] ? { readState: readStates[id] } : {}) })) })
  emit(); app.workspace.selectSession('a'); await app.chat.ensureHistory('a'); app.composer.setText('a', 'keep main')
  f.services.chat.forkSideChat.mockImplementation(async () => { const id = 'side-'+(++next); sides.push(id); emit(); return id })
  f.services.session.archive.mockImplementation(async id => { const index = sides.indexOf(id); if (index >= 0) sides.splice(index, 1); emit() })
  const featuresRegistry = createFeatureRegistry(), features = createFeatureHost(featuresRegistry, app), element = document.createElement('div'); document.body.append(element); const root = createRoot(element)
  const render = async (active = true) => act(async () => root.render(createElement(StrictMode, null, createElement(ApplicationProvider, { application: app }, createElement(CoreMessagesProvider, { messages: app.foundation.messages }, createElement(TooltipProvider, null, createElement(Workspace, { application: app, features, active })))))))
  await render()
  disposers.push(async () => { await act(async () => root.unmount()); features.dispose(); featuresRegistry.dispose(); app.dispose(); element.remove() })
  const open = async () => { await act(async () => element.querySelector<HTMLButtonElement>('[data-chat-main] button[aria-label="New side chat"]')!.click()); return app.sideChats.selected('a')! }
  return { ...f, app, element, open, render, emit, readStates }
}

it('实际面板新建/输入/切标签均使用侧聊自己的 id，收起保留草稿，关闭须确认', async () => {
  const f = await fixture(), first = await f.open()
  const main = f.element.querySelector<HTMLElement>('[data-chat-main]')!
  const panel = () => f.element.querySelector<HTMLElement>('[data-side-chat-panel]')!
  // 聊天与侧聊外框使用 overflow-clip 而非 overflow-hidden，防止 Windows 下 PgUp 触发 RevealSelection 滚走整页；遮挡外壳包住卡片本体。
  expect(main.className).toContain('overflow-clip')
  expect(main.className).not.toContain('overflow-hidden')
  expect(panel().className).toContain('overflow-clip')
  expect(panel().querySelector<HTMLElement>('[role="tabpanel"]')!.className).toContain('overflow-clip')
  expect(main.querySelector('.react-composer-occlusion .react-composer-card')).not.toBeNull()
  expect(panel().querySelector('.react-composer-occlusion .react-composer-card')).not.toBeNull()
  const editor = panel().querySelector<HTMLElement>('[contenteditable="true"]')!
  await act(async () => { editor.textContent = 'typed side draft'; editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'typed side draft' })) })
  expect(f.app.workspace.drafts.get(first.sessionId).draft).toBe('typed side draft')
  expect(f.app.workspace.drafts.get('a').draft).toBe('keep main')
  await act(async () => panel().querySelector<HTMLButtonElement>('button[aria-label="New side chat"]')!.click())
  expect(panel().querySelectorAll('[role="tab"]')).toHaveLength(2)
  await act(async () => panel().querySelectorAll<HTMLButtonElement>('[role="tab"]')[0].click())
  expect(panel().querySelector('[contenteditable]')?.textContent).toBe('typed side draft')
  await act(async () => panel().querySelector<HTMLButtonElement>('button[aria-label="Close tab"]')!.click())
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent === f.app.foundation.messages.t('sidePanel.sideChat.closeConfirm'))!
  await act(async () => confirm.click())
  expect(f.services.session.archive).toHaveBeenCalledWith(first.sessionId)
  expect(f.app.workspace.getSession(first.sessionId)).toBeNull()
  expect(f.app.workspace.visibleIds()).not.toContain(first.sessionId)
})

it('侧聊和主对话同时有审批时只响应被点击的卡片，双窗全局快捷键不串线', async () => {
  const f = await fixture(), side = await f.open()
  await act(async () => { f.events.interaction.emit(approval('main-approval', 'a')); f.events.interaction.emit(approval('side-approval', side.sessionId!)) })
  const sidePanel = f.element.querySelector('[data-side-chat-panel]')!
  const allow = [...sidePanel.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('Allow once'))!
  expect(allow).toBeDefined()
  await act(async () => allow.click())
  expect(f.services.chat.respondApproval).toHaveBeenCalledWith('side-approval', 'accept', undefined)
  expect(f.app.interactions.store.getState().requests.map(request => request.id)).toEqual(['main-approval'])
})

it('设置隐藏期间不把侧聊标已读，恢复后即时读回；语言切换不丢侧聊输入', async () => {
  const f = await fixture(), side = await f.open()
  await act(async () => f.app.composer.setText(side.sessionId!, 'persist pane draft'))
  await f.render(false)
  // 宿主报侧聊的一轮在读过之后结束：隐藏期间仍是未读，面板恢复后标已读
  f.readStates[side.sessionId!] = { lastTurnEnd: { at: 2, reason: 'completed' }, readAt: 1, markedUnread: false }
  await act(async () => f.emit())
  expect(isUnread(f.app.workspace.getSession(side.sessionId)?.readState)).toBe(true)
  expect(f.services.session.markRead).not.toHaveBeenCalledWith(side.sessionId)
  await f.render(true)
  expect(isUnread(f.app.workspace.getSession(side.sessionId)?.readState)).toBe(false)
  expect(f.services.session.markRead).toHaveBeenCalledWith(side.sessionId)
  await act(async () => f.app.foundation.preferences.setLocale('zh-CN'))
  expect(document.documentElement.lang).toBe('zh-CN')
  expect(f.element.querySelector('[data-side-chat-panel] [contenteditable]')?.textContent).toBe('persist pane draft')
  expect(f.element.querySelector('[data-side-chat-panel] button[aria-label="新建侧边对话"]')).not.toBeNull()
})
