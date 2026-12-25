// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it } from 'vitest'
import { Composer } from '@/components/react/chat/Composer'
import type { ChatGoal, ChatTodo } from '@/types'
import { approval, channel, hostSession } from './helpers/react-application'
import { renderFixture } from './helpers/react-render'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })

const TODOS: ChatTodo[] = [{ content: '看完年报', status: 'completed' }, { content: '算毛利率', status: 'inProgress' }]
const GOAL: ChatGoal = { id: 'g', revision: 1, objective: '写一页结论', phase: 'active', roundsStarted: 0, maxRounds: 5, armed: true }

async function status() {
  const f = await renderFixture(); cleanup.push(f.dispose)
  const todos = channel<[ChatTodo[]]>('a', [], [[]])
  f.services.chat.watchTodos.mockImplementation((_id, handler) => todos.subscribe(handler))
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
  f.app.workspace.selectSession('a'); await f.app.chat.ensureHistory('a')
  const setGoal = (goal: ChatGoal | null) => act(async () => f.app.goals.store.setState((state) => ({ goals: new Map(state.goals).set('a', goal) })))
  await f.render(h(Composer, { session: f.app.workspace.getSession('a')! }))
  const root = f.el.querySelector<HTMLElement>('[data-send-status]')!, item = () => root.querySelector<HTMLElement>('[aria-expanded]')
  // 测试环境没配模型，卡上总有一行「没有模型」的提示，不算在内
  return { ...f, todos, setGoal, root, item, sections: () => root.querySelectorAll('section').length }
}

it('没有要说的就一段都不画；给交互卡片让位再回来，展开的待办还展开着；清单清空后重新列的从收起开始', async () => {
  const f = await status()
  expect(f.sections()).toBe(0)
  await act(async () => f.todos.emit(TODOS))
  expect(f.item()!.textContent).toContain('算毛利率'); expect(f.root.querySelectorAll('li')).toHaveLength(0)
  await act(async () => f.item()!.click()); expect(f.root.querySelectorAll('li')).toHaveLength(2)
  await act(async () => f.events.interaction.emit(approval('approval', 'a'))); expect(f.root.hidden).toBe(true)
  await act(async () => f.app.interactions.dismissSession('a')); expect(f.root.hidden).toBe(false); expect(f.item()!.getAttribute('aria-expanded')).toBe('true')
  await act(async () => f.todos.emit([])); expect(f.sections()).toBe(0)
  await act(async () => f.todos.emit(TODOS)); expect(f.item()!.getAttribute('aria-expanded')).toBe('false')
})

it('Goal 完成时连同开着的编辑框一起收起，下一个 Goal 不会带着它出现', async () => {
  const f = await status()
  await f.setGoal(GOAL)
  await act(async () => f.root.querySelector<HTMLElement>(`[aria-label="${f.app.foundation.messages.t('chat.goal.edit')}"]`)!.click())
  expect(document.querySelector('[role=dialog]')).not.toBeNull()
  await f.setGoal({ ...GOAL, phase: 'complete' }); expect(document.querySelector('[role=dialog]')).toBeNull(); expect(f.sections()).toBe(0)
  await f.setGoal({ ...GOAL, id: 'g2' }); expect(f.sections()).toBe(1); expect(document.querySelector('[role=dialog]')).toBeNull()
})
