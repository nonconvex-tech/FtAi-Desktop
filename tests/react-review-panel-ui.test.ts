// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createElement as h } from 'react'
import { ReviewPanel } from '@/components/react/panels/ReviewPanel'
import type { Message, Session, TurnChangeSummary } from '@/types'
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

const summary: TurnChangeSummary = {
  sessionId: 'b', seq: 1, recordedAt: 0, turnId: 't1', cwd: '/repo', total: 2,
  files: [
    { path: 'src/a.ts', kind: 'update', added: 2, removed: 1 },
    { path: '/elsewhere/x.ts', kind: 'add', added: 3, removed: 0 },
  ],
}

it('上一轮：渲染汇总条、文件头的图标/路径/增删/类型配色与过滤树', async () => {
  const f = await fixture(() => ({ cwd: '/repo', messages: [{ id: 'm', role: 'assistant', content: '', timestamp: 1, turnChanges: summary } as never] }))
  const toolbar = f.el.querySelector('header.page-toolbar')!
  expect(toolbar.getAttribute('data-size')).toBe('panel')
  // 范围触发器带数量胶囊；统计按记录合计
  expect(toolbar.textContent).toContain(f.t('changes.scope.lastTurn') + '2')
  expect(toolbar.textContent).toContain('+5−1')
  expect(f.el.textContent).toContain(f.t('changes.local.filesModified', { count: '2' }))
  const [first, outside] = [...f.el.querySelectorAll('[data-review-path]')]
  expect(first.querySelector('[aria-label="src/a.ts"]')).toBeTruthy()
  expect(first.textContent).toContain('+2−1M')
  expect(first.querySelector('.text-info')?.textContent).toBe('M')
  // 工作区外的文件保留绝对位置
  expect(outside.querySelector('[aria-label="/elsewhere/x.ts"]')).toBeTruthy()
  expect(outside.querySelector('.text-success.font-medium')?.textContent).toBe('A')
  // 过滤树：无筛选框，目录行带圆点，文件行状态字母靠右并着色；工作区外文件不进树
  expect(f.el.querySelector('input')).toBeNull()
  expect(f.el.querySelector('[data-path="/repo/src"] .bg-info\\/70')).toBeTruthy()
  expect(f.el.querySelector('[data-path="/repo/src/a.ts"] .ml-auto')?.textContent).toBe('M')
  expect(f.el.querySelector('[data-path="/elsewhere/x.ts"]')).toBeNull()
})

it('上一轮没有记录时显示带图标的空态，不显示加载文案', async () => {
  const f = await fixture(() => ({}))
  expect(f.el.textContent).toContain(f.t('changes.local.emptyTitle'))
  expect(f.el.textContent).toContain(f.t('changes.local.emptyDescription'))
  expect(f.el.textContent).not.toContain(f.t('changes.git.loading'))
})

it('未暂存：段头与数量、未跟踪记 A 且不给丢弃、操作顺序为打开/丢弃/暂存', async () => {
  const change = { oldPath: null, indexStatus: ' ', staged: false, unstaged: true, conflicted: false }
  const f = await fixture(() => ({ projectId: 'p' }), 'unstaged', (w) => {
    w.mocks.git.statusPage.mockResolvedValue({ repoRoot: '/repo', branch: 'main', total: 2, nextOffset: null, changes: [
      { ...change, path: 'a.ts', worktreeStatus: 'M', untracked: false },
      { ...change, path: 'new.ts', worktreeStatus: '?', untracked: true },
    ] } as never)
  })
  const header = f.el.querySelector('section .sticky.top-0')!
  expect(header.textContent).toContain(f.t('changes.git.unstaged') + '2' + f.t('changes.git.stageAll'))
  const [tracked, untracked] = [...f.el.querySelectorAll('[data-review-path]')]
  expect([...tracked.querySelectorAll('[role=button][aria-label]')].map((n) => n.getAttribute('aria-label'))).toEqual([
    f.t('sidePanel.file.openInTab'), f.t('changes.git.discard'), f.t('changes.git.stage'),
  ])
  expect(untracked.querySelector('.text-success.font-medium')?.textContent).toBe('A')
  expect(untracked.querySelector(`[aria-label="${f.t('changes.git.discard')}"]`)).toBeNull()
  // 不再有分支名行；未暂存没有提交区
  expect(f.el.textContent).not.toContain('main')
  expect(f.el.querySelector('textarea')).toBeNull()
})
