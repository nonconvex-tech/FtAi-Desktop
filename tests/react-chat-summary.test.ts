import { describe, expect, it, vi } from 'vitest'
import { chatSummaryVisible, chatSummaryWorkspaceTitle, createChatSummary, type ChatSummaryGit } from '@/stores/react/chat-summary'

function preferences(open: boolean | null = null) {
  return { read: () => ({ width: null, open: true }), writeWidth: vi.fn(), writeOpen: vi.fn(), readChatSummaryOpen: () => open, writeChatSummaryOpen: vi.fn() }
}
const entry = (path: string) => ({ path, oldPath: null, indexStatus: '', worktreeStatus: '', staged: false, unstaged: true, untracked: false, conflicted: false })
function git(available: boolean, staged: string[], unstaged: string[], totals?: { staged: number; unstaged: number }): ChatSummaryGit {
  return {
    probe: vi.fn(async () => ({ available })),
    statusPage: vi.fn(async (_cwd: string, scope: 'staged' | 'unstaged') => {
      const paths = scope === 'staged' ? staged : unstaged
      return { repoRoot: '/r', branch: 'main', changes: paths.map(entry), total: totals?.[scope] ?? paths.length, nextOffset: null }
    }),
  } as unknown as ChatSummaryGit
}

describe('摘要卡片的开合', () => {
  it('没存过时默认打开；宽屏切换写入偏好', () => {
    const prefs = preferences(), summary = createChatSummary(prefs)
    expect(chatSummaryVisible(summary.store.getState())).toBe(true)
    summary.toggle()
    expect(chatSummaryVisible(summary.store.getState())).toBe(false)
    expect(prefs.writeChatSummaryOpen).toHaveBeenLastCalledWith(false)
  })

  it('读回存下的偏好', () => {
    expect(chatSummaryVisible(createChatSummary(preferences(false)).store.getState())).toBe(false)
  })

  it('窄屏不常驻，点开是临时的，不改偏好；宽度变化时收起', () => {
    const prefs = preferences(true), summary = createChatSummary(prefs)
    summary.setWide(false)
    expect(chatSummaryVisible(summary.store.getState())).toBe(false)
    summary.toggle()
    expect(chatSummaryVisible(summary.store.getState())).toBe(true)
    expect(prefs.writeChatSummaryOpen).not.toHaveBeenCalled()
    summary.closePeek()
    expect(chatSummaryVisible(summary.store.getState())).toBe(false)
    summary.toggle()
    summary.setWide(true)
    expect(summary.store.getState()).toMatchObject({ peek: false, open: true })
    summary.setWide(false)
    expect(chatSummaryVisible(summary.store.getState())).toBe(false)
  })
})

describe('工作区这一块的标题', () => {
  it('项目内始终是项目名，有没有变更都显示', () => {
    expect(chatSummaryWorkspaceTitle({ projectId: 'p', cwd: '/r/repo' }, '行情', false)).toBe('行情')
    expect(chatSummaryWorkspaceTitle({ projectId: 'p', cwd: '/r/repo' }, '行情', true)).toBe('行情')
  })

  it('项目外没有变更时不显示，不把默认目录的名字摆出来', () => {
    expect(chatSummaryWorkspaceTitle({ projectId: null, cwd: '/home/me/FtAi' }, undefined, false)).toBeNull()
  })

  it('项目外有变更时用目录名说明改动在哪', () => {
    expect(chatSummaryWorkspaceTitle({ projectId: null, cwd: '/r/repo/' }, undefined, true)).toBe('repo')
    expect(chatSummaryWorkspaceTitle({ projectId: null, cwd: 'C:\\r\\repo' }, undefined, true)).toBe('repo')
  })
})

describe('变更的文件数', () => {
  it('不是 git 仓库或没有 git 服务时为 null', async () => {
    expect(await createChatSummary(preferences(), git(false, [], [])).changedFiles('/r')).toBeNull()
    expect(await createChatSummary(preferences()).changedFiles('/r')).toBeNull()
  })

  it('暂存和未暂存的同一文件只算一次', async () => {
    expect(await createChatSummary(preferences(), git(true, ['a', 'b'], ['b', 'c'])).changedFiles('/r')).toBe(3)
  })

  it('一页放不下时按范围的总数估算', async () => {
    expect(await createChatSummary(preferences(), git(true, ['a'], ['b'], { staged: 1, unstaged: 900 })).changedFiles('/r')).toBe(900)
  })
})
