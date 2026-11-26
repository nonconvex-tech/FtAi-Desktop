// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { Sidebar } from '@/components/react/sidebar/Sidebar'
import { SidebarDialogs } from '@/components/react/sidebar/SidebarDialogs'
import { createShell } from '@/stores/react/shell'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { NoticeToast } from '@/components/react/NoticeToast'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'
import type { ScheduleCatalogEntry } from '@/services/schedule.service'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const disposers: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose(); vi.unstubAllGlobals() })
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === label || button.getAttribute('aria-label') === label)!
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
  const f = applicationFixture(), app = createApplication(f.services); await app.ready
  await app.foundation.preferences.setLocale('en-US')
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { title: 'A' }), hostSession('b', { title: 'B' })], sideChats: [] })
  app.workspace.selectSession('a')
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), shell = createShell(app, features)
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element)
  await act(async () => root.render(createElement(StrictMode, null, createElement(CoreMessagesProvider, { messages: app.foundation.messages }, createElement(TooltipProvider, null, createElement(Sidebar, { application: app, shell }), createElement(SidebarDialogs, { app, shell }), createElement(NoticeToast, { application: app }))))))
  disposers.push(async () => { await act(async () => root.unmount()); shell.dispose(); features.dispose(); registry.dispose(); app.dispose(); element.remove() })
  const rename = async (id: string) => {
    await act(async () => { app.workspace.selectSession(id) })
    await act(async () => document.querySelector(`[data-session-row="${id}"] [data-session-title]`)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
  }
  const archive = async (id: string) => { await act(async () => document.querySelector<HTMLButtonElement>(`[data-session-row="${id}"] button[aria-label="Archive chat"]`)!.click()) }
  return { ...f, app, element, rename, archive }
}

it('侧栏双击重命名捕获 A，失败保留弹窗与草稿，关闭后迟到成功不关闭 B 的弹窗', async () => {
  const f = await fixture(), first = deferred<void>(), late = deferred<void>()
  await f.rename('a')
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Rename chat"]')!
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'New A'); input.dispatchEvent(new Event('input', { bubbles: true })) })
  f.services.session.rename.mockReturnValueOnce(first.promise)
  await act(async () => document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(f.services.session.rename).toHaveBeenCalledWith('a', 'New A')
  expect(button('Confirm').disabled).toBe(true)
  await act(async () => { first.reject(new Error('offline')); await Promise.resolve() })
  expect(document.querySelector('input')?.value).toBe('New A')
  f.services.session.rename.mockReturnValueOnce(late.promise)
  await act(async () => document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  await act(async () => button('Cancel').click())
  await f.rename('b')
  await act(async () => { late.resolve(); await Promise.resolve() })
  expect(document.querySelector('input')?.value).toBe('B')
  expect(f.app.workspace.getSession('a')?.title).toBe('New A')
})

it('任务确认取消不归档，确认后原行消失，真实撤销提示恢复会话并即时切换语言', async () => {
  const f = await fixture()
  f.services.sessionOperations.schedules.catalog.mockResolvedValue([{ sessionId: 'a', status: 'paused' }] as ScheduleCatalogEntry[])
  await f.archive('a')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('1')
  await act(async () => button('Cancel').click())
  expect(f.services.session.archive).not.toHaveBeenCalled()
  await f.archive('a')
  await act(async () => button('Archive').click())
  expect(document.querySelector('[data-session-row="a"]')).toBeNull()
  expect(f.app.workspace.getSession('a')?.archived).toBe(true)
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Undo, or view archived chats in Settings')
  await act(async () => f.app.foundation.preferences.setLocale('zh-CN'))
  expect(document.querySelector('[role="status"]')?.textContent).toContain('撤销，或在 设置 中查看已归档对话')
  expect(document.documentElement.lang).toBe('zh-CN')
  await act(async () => button('撤销').click())
  expect(document.querySelector('[data-session-row="a"]')).not.toBeNull()
  expect(f.services.sessionOperations.releaseChromeGroup).not.toHaveBeenCalled()
})

it('重命名清空后点确认提示必填，不提交', async () => {
  const f = await fixture()
  await f.rename('a')
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Rename chat"]')!
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '  '); input.dispatchEvent(new Event('input', { bubbles: true })) })
  await act(async () => button('Confirm').click())
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('This field is required')
  expect(input.getAttribute('aria-invalid')).toBe('true')
  expect(f.services.session.rename).not.toHaveBeenCalled()
})

it('侧栏先于应用就绪渲染时，就绪后置顶与归档按钮随即可用', async () => {
  const f = await fixture()
  const archive = () => document.querySelector<HTMLButtonElement>('[data-session-row="b"] button[aria-label="Archive chat"]')!
  const pin = () => document.querySelector<HTMLButtonElement>('[data-session-row="b"] button[aria-label="Pin chat"]')!
  // 冷启动时会话目录先投影成行，之后还要等工作树初始化等步骤才就绪；这里按这个顺序重放阶段。
  await act(async () => f.app.store.setState({ phase: 'starting' }))
  expect(archive().disabled).toBe(true)
  expect(pin().disabled).toBe(true)
  await act(async () => f.app.store.setState({ phase: 'ready' }))
  expect(archive().disabled).toBe(false)
  expect(pin().disabled).toBe(false)
})
