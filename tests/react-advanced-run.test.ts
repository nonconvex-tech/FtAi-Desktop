import { afterEach, expect, it, vi } from 'vitest'
import type { ChatTodo } from '@/types'
import { createWorkspace } from '@/stores/react/workspace'
import { createChat } from '@/stores/react/chat'
import { channel, applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).reverse().forEach(dispose => dispose()) })
async function fixture() {
  const f = applicationFixture(), workspace = createWorkspace(f.services.foundation.persistence, f.services.session, key => key)
  await workspace.hydrate(); workspace.applyCatalog({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  workspace.selectSession('a'); cleanup.push(() => workspace.dispose())
  return { ...f, workspace }
}

it('Todo 是宿主整份镜像，下一轮空清单移除；A/B 回调隔离且销毁后不回写', async () => {
  const f = await fixture(), events = new Map<string, ReturnType<typeof channel<[ChatTodo[]]>>>()
  f.services.chat.watchTodos.mockImplementation((id, handler) => { const event = channel<[ChatTodo[]]>(id, [], [[]]); events.set(id, event); return event.subscribe(handler) })
  const chat = createChat(f.workspace, f.services.chat); cleanup.push(chat.dispose); chat.connect(); await chat.ensureHistory('a'); await chat.ensureHistory('b')
  events.get('a')!.emit([{ content: 'A', status: 'inProgress' }]); events.get('b')!.emit([{ content: 'B', status: 'completed' }])
  expect(chat.store.getState().sessions.get('a')!.todos[0].content).toBe('A'); events.get('a')!.emit([])
  expect(chat.store.getState().sessions.get('a')!.todos).toEqual([]); expect(chat.store.getState().sessions.get('b')!.todos[0].content).toBe('B')
  chat.dispose(); for (const event of events.values()) { expect(event.stops[0]).toHaveBeenCalledTimes(1); event.stale[0]([{ content: 'late', status: 'pending' }]) }
  expect(chat.store.getState().sessions.size).toBe(0)
})
