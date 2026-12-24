import { afterEach, expect, it, vi } from 'vitest'
import { panelsFixture } from './helpers/react-panels'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup.splice(0).reverse().forEach(fn => fn())
  vi.unstubAllGlobals()
})

const A = 'chat:a', B = 'chat:b'

it('对比范围按会话各存一份，从对话打开的轮次只在这次运行里有效', async () => {
  const f = await panelsFixture(cleanup, { scopes: { [A]: { tabs: [{ kind: 'review' }], review: { scope: 'commit', commit: 'abc', branch: 'dev' } } }, openScopes: [A] }),
    { panels, app } = f,
    review = (key: string) => panels.store.getState().scopes.get(key)?.review
  expect(review(A)).toEqual({ scope: 'commit', commit: 'abc', branch: 'dev' })
  panels.openReview('a', 'turn-1', 'src/a.ts')
  expect(review(A)).toEqual({ scope: 'lastTurn', commit: 'abc', branch: 'dev', turnId: 'turn-1' })
  // 不带轮次再打开：仍是「上一轮」，但看最新的
  panels.openReview('a')
  expect(review(A)?.turnId).toBeUndefined()
  panels.openReview('a', 'turn-1')
  panels.persist()
  const saved = JSON.parse(JSON.stringify(f.prefs.writeScopes.mock.lastCall![0]))
  expect(saved[A].review).toEqual({ scope: 'lastTurn', commit: 'abc', branch: 'dev' })
  // 从对话打开某一轮不影响别的会话默认看什么
  app.workspace.selectSession('b')
  app.workbench!.setReviewScope('uncommitted')
  panels.openReview('a', 'turn-1')
  panels.openReview('b')
  expect(review(B)?.scope).toBe('uncommitted')
})
