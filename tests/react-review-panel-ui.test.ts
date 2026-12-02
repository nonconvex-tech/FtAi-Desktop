// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createElement as h } from 'react'
import { ReviewPanel } from '@/components/react/panels/ReviewPanel'
import type { Message, Session } from '@/types'
import { hostSession } from './helpers/react-application'
import { workbenchFixture } from './helpers/react-workbench'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

/** 审阅面板按真实应用与工作台渲染；会话与项目直接写进工作区快照，Git 结果由服务端口给出。 */
async function fixture(patch: (session: Session) => Partial<Session> & { messages?: Message[] }, scope: 'lastTurn' | 'unstaged' = 'lastTurn', setup?: (w: ReturnType<typeof workbenchFixture>) => void) {
  const w = workbenchFixture()
  setup?.(w)
  const read = w.mocks.preferences.read
  w.mocks.preferences.read = () => ({ ...read(), scope } as ReturnType<typeof read>)
  const f = await renderFixture({ ...w, services: { ...w.services, workbench: w.workbench } })
  cleanup.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('b')], sideChats: [] })
  const sessions = new Map(f.app.workspace.store.getState().sessions), session = sessions.get('b')!
  const { messages, ...fields } = patch(session)
  sessions.set('b', { ...session, ...fields })
  f.app.workspace.store.setState({ sessions, projects: [{ id: 'p', name: 'repo', folderPath: '/repo' } as never] })
  if (messages) f.app.workspace.updateMessages('b', () => messages)
  await f.render(h(ReviewPanel, { tab: { id: 'review:1', kind: 'review', ownerId: 'b' }, visible: true }))
  await settleRender()
  return { ...f, w, t: f.app.foundation.messages.t }
}

it('上一轮没有记录时显示带图标的空态，不显示加载文案', async () => {
  const f = await fixture(() => ({}))
  expect(f.el.textContent).toContain(f.t('changes.local.emptyTitle'))
  expect(f.el.textContent).toContain(f.t('changes.local.emptyDescription'))
  expect(f.el.textContent).not.toContain(f.t('changes.git.loading'))
})
