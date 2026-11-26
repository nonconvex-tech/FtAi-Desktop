// @vitest-environment jsdom
import { createElement, StrictMode, type ReactNode } from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChatGoal } from '@/types'
import { createApplication } from '@/stores/react/application'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { GoalStatus, TodoStatus } from '@/components/react/chat/RunStatus'
import { applicationFixture, channel, deferred, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); vi.unstubAllGlobals() })
const goal = (revision = 1): ChatGoal => ({ id: 'g', revision, objective: 'goal '+revision, phase: 'paused', armed: false, roundsStarted: 1, maxRounds: 256 })
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
  const f = applicationFixture(), goals = channel<[ChatGoal | null]>('goal', [], [goal()])
  f.services.goal.watch.mockImplementation((_id, handler) => goals.subscribe(handler))
  const app = createApplication(f.services); await app.ready
  await app.foundation.preferences.setLocale('en-US')
  app.workspace.applyCatalog({ ready: true, sessions: [hostSession('a')], sideChats: [] }); app.workspace.selectSession('a')
  const element = document.createElement('div'), layer = document.createElement('div'); document.body.append(element, layer); app.browserRuntime.setLayer(layer)
  const root = createRoot(element)
  const render = async (node: ReactNode) => { await act(async () => root.render(createElement(StrictMode, null, createElement(ApplicationProvider, { application: app }, createElement(CoreMessagesProvider, { messages: app.foundation.messages }, createElement(TooltipProvider, null, node)))))) }
  cleanup.push(async () => { await act(async () => root.unmount()); app.dispose(); element.remove(); layer.remove() })
  return { ...f, app, goals, element, render }
}

it('Goal 编辑对话框保留打开时的修订，宿主拒绝后不改成本地新版本重试；完成目标隐藏状态栏', async () => {
  const f = await fixture(), update = deferred<void>()
  f.services.goal.edit.mockReturnValueOnce(update.promise)
  await f.render(createElement(GoalStatus, { sessionId: 'a' }))
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.getAttribute('aria-label') === label || button.textContent === label)!
  await act(async () => button('Edit goal').click())
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  await act(async () => f.goals.emit(goal(2)))
  await act(async () => button('Save').click())
  expect(f.services.goal.edit).toHaveBeenCalledExactlyOnceWith('a', goal(1), 'goal 1')
  expect(f.element.querySelector('[aria-label="Goal actions"] button')?.hasAttribute('disabled')).toBe(true)
  await act(async () => { update.reject(new Error('stale')); await Promise.resolve() })
  expect(f.services.goal.edit).toHaveBeenCalledTimes(1)
  expect(f.app.goals.store.getState().goals.get('a')?.revision).toBe(2)
  await act(async () => f.goals.emit({ ...goal(3), phase: 'complete' }))
  expect(f.element.querySelector('[aria-label="Current goal"]')).toBeNull()
})

it('Todo 默认收起，展开后展示本地化状态和完成样式，宿主清空后不残留旧项', async () => {
  const f = await fixture()
  const todos = [{ content: 'todo running', status: 'inProgress' as const }, { content: 'todo done', status: 'completed' as const }]
  await f.render(createElement(TodoStatus, { todos }))
  expect(f.element.querySelector('button')?.getAttribute('aria-expanded')).toBe('false')
  expect(f.element.querySelector('ul')).toBeNull()
  await act(async () => f.element.querySelector('button')!.click())
  expect(f.element.querySelectorAll('li')).toHaveLength(2)
  expect(f.element.querySelector('.line-through')?.textContent).toBe('todo done')
  expect(f.element.querySelectorAll('.sr-only')).toHaveLength(2)
  await f.render(createElement(TodoStatus, { todos: [] }))
  expect(f.element.querySelectorAll('li')).toHaveLength(0)
})
