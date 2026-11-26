// @vitest-environment jsdom
import { act, createElement as h } from 'react'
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

it('git 项目显示启动模式与分支两个 chip，切到工作树后分支 chip 显示基准与未提交蓝点', async () => {
  const f = await fixture(true)
  const t = f.app.foundation.messages.t
  const mode = f.el.querySelector<HTMLButtonElement>(`button[aria-label="${t('worktree.launchMode')}"]`)!
  const branch = () => f.el.querySelector<HTMLButtonElement>(`button[aria-label="${t('worktree.branches')}"]`)
  expect(mode.className).toContain('h-7 max-w-56 shrink-0 items-center gap-1.5 rounded-full px-2 text-composer')
  expect(mode.textContent).toBe(t('worktree.modeChipLocal'))
  expect(branch()?.textContent).toBe('main')
  await act(async () => f.launch.setWorktree())
  const base = f.el.querySelector<HTMLButtonElement>(`button[aria-label="${t('worktree.baseBranch')}"]`)!
  expect(mode.textContent).toBe(t('worktree.modeChipWorktree'))
  expect(base.textContent).toBe(t('worktree.localStateChip', { branch: 'main' }))
  expect(base.querySelector('.bg-primary.rounded-full')).not.toBeNull()
})

it('非 git 项目不渲染任何控件', async () => {
  const f = await fixture(false)
  expect(f.el.childElementCount).toBe(0)
})
