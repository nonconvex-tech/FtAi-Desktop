import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Executor } from '../src/executor.ts'
import type { Ticket } from '../src/types.ts'
import { memoryStore } from './memory-store.ts'

let root: string, repo: string
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const branches = () => git(repo, 'branch', '--format=%(refname:short)').split('\n')

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'superagent-removal-'))
  repo = join(root, 'repo')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  git(repo, 'config', 'user.name', 't')
  git(repo, 'config', 'user.email', 't@example.invalid')
  git(repo, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'init')
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

/** 一张停着的工单，worktree 里有没提交的改动；`gone` 是已经被删掉的会话。 */
async function setup(gone: string[] = []) {
  const store = memoryStore(), deleted: string[] = [], archived: string[] = []
  const home = {
    on() {}, logger: { warn() {} },
    sessionQuery: { readTitle: async (id: string) => { if (gone.includes(id)) throw Object.assign(new Error('gone'), { code: 'session/not-found' }); return 't' } },
    workspaceRegistry: { archiveSession: async (id: string) => { archived.push(id) }, unarchiveSession: async () => {} },
    workingDirectory: { set: async () => {} }, sessionLog: { delete: async (id: string) => { deleted.push(id) } },
  } as unknown as Context
  const executor = new Executor(home, store, { memory: async () => '', memoryTools: () => [], memoryRoot: '/none', git: async () => null, hints: () => [], blockedTools: () => new Map<string, string>(), repos: async () => new Map<string, string>(), projects: async () => new Map<string, string>(), appData: '/data/host', reassess() {}, changed() {} })
  // 对话还挂着；会话已经没了的停不下来
  if (gone.includes('s1')) (executor as unknown as { agents: Map<string, unknown> }).agents.set('t1', Promise.resolve({ agent: { cancel: async () => { throw new Error('session s1 does not exist') } }, dispose: async () => {} }))
  const path = join(root, 'wt'), branch = 'superagent/t1'
  git(repo, 'worktree', 'add', '-q', '-b', branch, path)
  writeFileSync(join(path, 'fix.txt'), 'fix\n')
  const ticket: Ticket = {
    id: 't1', title: '修登录', status: 'ready', createdAt: 0, updatedAt: 5, activeAt: Date.now(), endedAt: null, triggerIds: [], threads: [], judgment: '',
    repo, sessionId: 's1', worktree: { path, branch, base: 'main', head: git(repo, 'rev-parse', 'main') }, reportedAt: 5, inbox: [],
  }
  await store.table('tickets').put('t1', ticket)
  return { store, executor, deleted, archived, path, branch, left: () => executor.branches.leftovers(new Set()) }
}

describe('删工单时没合并的改动', () => {
  it('本机确认过的删除对话：分支一起删', async () => {
    const { executor, store, path } = await setup(['s1'])
    executor.confirmDeletion(['s1'])
    await executor.forgetSessions(['s1'])
    expect(store.table('tickets').get('t1')).toBeUndefined()
    expect(existsSync(path)).toBe(false)
    expect(branches()).toEqual(['main'])
  })

  it('没确认过的（从别的设备上删）：改动提交到分支上留着，带标题列进闲置分支，可以清理', async () => {
    const { executor, store, path, branch, left, archived } = await setup(['s1'])
    executor.confirmDeletion(['other'])
    await executor.forgetSessions(['s1'])
    expect(store.table('tickets').get('t1')).toBeUndefined()
    expect(existsSync(path)).toBe(false)
    expect(git(repo, 'show', `${branch}:fix.txt`)).toBe('fix')
    expect(archived).toEqual([])
    expect(await left()).toEqual([{ ticketId: 't1', title: '修登录', repo, activeAt: null }])
    expect(await executor.branches.clear('t1')).toBe(true)
    expect(branches()).toEqual(['main'])
  })

  it('没提示过就移除项目：对话只归档，worktree 早被删掉的分支也留着', async () => {
    const { executor, deleted, archived, path, branch, left } = await setup()
    git(path, 'add', '.')
    git(path, 'commit', '-qm', 'fix')
    rmSync(path, { recursive: true })
    await executor.destroy('t1', false, true)
    expect([deleted, archived]).toEqual([[], ['s1']])
    expect(branches()).toContain(branch)
    expect(await left()).toHaveLength(1)
  })

  it('没提示过、worktree 停在变基半路：先不拆，记录留着下次接着，仍按留着分支处理', async () => {
    const { executor, store, path } = await setup()
    git(path, 'checkout', '-q', '--detach')
    await executor.destroy('t1', false, true)
    expect(existsSync(join(path, 'fix.txt'))).toBe(true)
    expect(store.table('tickets').get('t1')).toMatchObject({ deleted: true, keepCode: true })
    git(path, 'checkout', '-q', 'superagent/t1')
    await executor.destroy('t1', true)
    expect(store.table('tickets').get('t1')).toBeUndefined()
    expect(branches()).toContain('superagent/t1')
  })
})

describe('拆掉很久没动的 worktree', () => {
  it('合并冲突停在半路的不拆、不提交冲突标记；解决之后再拆', async () => {
    const { executor, store, path, branch } = await setup()
    const write = (cwd: string, text: string) => { writeFileSync(join(cwd, 'a.txt'), text); git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', text.trim()) }
    write(path, 'ours\n')
    write(repo, 'theirs\n')
    expect(() => git(path, 'merge', 'main')).toThrow()
    const ticket = store.table('tickets').get('t1')!, before = git(repo, 'rev-parse', branch)
    await executor.branches.cleanup(ticket)
    expect(existsSync(path)).toBe(true)
    expect(git(repo, 'rev-parse', branch)).toBe(before)
    writeFileSync(join(path, 'a.txt'), 'both\n')
    git(path, 'add', '.')
    await executor.branches.cleanup(ticket)
    expect(existsSync(path)).toBe(false)
    expect(git(repo, 'show', `${branch}:a.txt`)).toBe('both')
  })
})

describe('在拆掉 worktree 的对话里接着说话', () => {
  it('两件事项同时重建互不影响：一件失败，另一件照常；同一件只建一次', async () => {
    const { executor, store, path } = await setup()
    const internals = executor as unknown as { agents: Map<string, unknown>; missingWorktree(id: string, tool: string): Promise<string | undefined> }
    const other = join(root, 'wt2')
    await store.table('tickets').put('t2', { ...store.table('tickets').get('t1')!, id: 't2', sessionId: 's2', worktree: { path: other, branch: 'superagent/t2', base: 'main' } })
    for (const id of ['t1', 't2']) internals.agents.set(id, Promise.resolve({ agent: { id, inject: async () => {} }, dispose: async () => {} }))
    // t1 的分支被用户在自己的仓库里检出着，重建不了
    git(path, 'add', '.')
    git(path, 'commit', '-qm', 'fix')
    git(repo, 'worktree', 'remove', path)
    git(repo, 'switch', '-q', 'superagent/t1')
    const [failed, first, second] = await Promise.all([internals.missingWorktree('t1', 'bash'), internals.missingWorktree('t2', 'bash'), internals.missingWorktree('t2', 'bash')])
    expect(failed).toContain('report blocked')
    expect([first, second]).toEqual([expect.stringContaining('set up again'), expect.stringContaining('set up again')])
    expect(existsSync(other)).toBe(true)
  })
})
