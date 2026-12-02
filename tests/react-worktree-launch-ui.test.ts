// @vitest-environment jsdom
import { createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createWorktreeLaunch } from '@/stores/react/worktree-launch'
import { WorktreeLaunchControls } from '@/components/react/sidebar/WorktreeLaunchControls'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

async function fixture(available: boolean) {
  const f = await renderFixture()
  f.events.projects.emit({ ready: true, projects: [{ id: 'repo', name: 'repo', folderPath: '/repo', createdAt: 1, updatedAt: 1 }] })
  f.events.sessions.emit({ ready: true, sessions: [], sideChats: [] })
  f.app.chatNavigation.newChat('repo')
  const draft = f.app.workspace.store.getState().currentSessionId!
  const launch = createWorktreeLaunch(f.app, {
    probe: vi.fn(async () => ({ available, reason: null, reasonCode: null, repoRoot: '/repo', watchPaths: [] })),
    status: vi.fn(async () => ({ branch: 'main', changes: [{ path: 'a.ts' }] })),
    comparisonOptions: vi.fn(async () => ({ currentBranch: 'main', localBranches: ['main', 'dev'], commits: [] })),
    checkout: vi.fn(),
    createBranch: vi.fn()
  } as never)
  cleanups.push(async () => {
    await f.dispose()
    launch.dispose()
  })
  await f.render(h(WorktreeLaunchControls, { app: f.app, launch, sessionId: draft }))
  await settleRender()
  return { ...f, launch, draft }
}

it('非 git 项目不渲染任何控件', async () => {
  const f = await fixture(false)
  expect(f.el.childElementCount).toBe(0)
})
