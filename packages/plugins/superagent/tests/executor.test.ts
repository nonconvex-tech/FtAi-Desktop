import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from 'cordis'
import { Executor, TICKET_PRESET } from '../src/executor.ts'
import { DEFAULT_SETTINGS } from '../src/settings.ts'
import { patchState, type Store } from '../src/store.ts'
import { outboundGuard } from '../src/tools.ts'
import type { Ticket, Trigger } from '../src/types.ts'
import { memoryStore } from './memory-store.ts'
import { snapshot } from '../src/snapshot.ts'

const trigger = (id: string, extra: Partial<Trigger> = {}): Trigger => ({
  id, source: 'git', thread: 'git:h:p#1', at: 1, author: '李四', title: 'p #1', text: '登录报错', url: null, kind: 'assigned', priority: 'high', threadIsTask: true,
  status: 'routed', ticketId: 't1', rejectedBy: [], timeouts: 0, ...extra,
})
/** 假 worktree 建在临时目录里：执行器开会话前会查 worktree 还在不在 */
const worktreeRoot = mkdtempSync(join(tmpdir(), 'superagent-wt-'))
const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({
  id, title: '修复登录', status: 'queued', createdAt: 0, updatedAt: 0, endedAt: null, triggerIds: [], threads: [], judgment: '要修',
  repo: null, sessionId: null, worktree: null, reportedAt: null, inbox: [], ...extra,
})

type Tools = Map<string, { execute(args: unknown): Promise<unknown> }>
/** 假的宿主：每个会话一份工具表；`script` 决定会话收到消息后做什么。 */
function fakeHost(script: (tools: Tools, text: string, session: string) => Promise<void>) {
  let next = 0
  const sessions = new Map<string, { tools: Tools; guard: ((execution: { arguments: unknown }) => string | undefined) | undefined; texts: string[] }>()
  const create = vi.fn(async (options: { setup(ctx: unknown, agent: unknown): void; meta?: { cwd?: string } }) => {
    const id = `s${++next}`
    const session = { tools: new Map() as Tools, texts: [] as string[], guard: undefined as ((execution: { arguments: unknown }) => string | undefined) | undefined }
    sessions.set(id, session)
    let idle = Promise.resolve()
    const agent = {
      id,
      followup: vi.fn(async (message: { content: { text: string }[] }) => { session.texts.push(message.content[0]!.text); idle = script(session.tools, message.content[0]!.text, id) }),
      whenIdle: () => idle,
      cancel: vi.fn(async () => {}),
    }
    options.setup({
      tools: { register: (tool: { name: string; execute(args: unknown): Promise<unknown> }) => { session.tools.set(tool.name, tool); return () => {} }, guard: (guard: typeof session.guard) => { session.guard = guard; return () => {} } },
      systemPrompt: { section: () => () => {} },
    }, agent)
    return { agent, dispose: vi.fn(async () => {}) }
  })
  let status: ((payload: { agent: { id: string }; status: 'idle' | 'running' }) => void) | undefined
  const ctx = {
    on: (name: string, listener: typeof status) => { if (name === 'agent/status') status = listener; return () => {} },
    logger: { warn: vi.fn(), info: vi.fn() },
    agents: { create, resume: vi.fn() },
    ftaiConfiguredModels: { get: vi.fn(async () => null) },
    permissionPresets: { set: vi.fn(async () => {}) },
    workspaceRegistry: { archiveSession: vi.fn(async () => []), archivedSessionIds: vi.fn(async () => ['s-old2']), resolveByPath: vi.fn(async (): Promise<{ id: string } | null> => null) },
    workingDirectory: { set: vi.fn(async (_id: string, path: string) => path) },
    ftaiWorktrees: { create: vi.fn(async (_repo: string, branch: string) => { const path = join(worktreeRoot, branch); mkdirSync(path, { recursive: true }); return { path, branch, baseBranch: 'main', projectPath: '/r', headCommit: 'abc' } }), remove: vi.fn(async () => {}) },
  } as unknown as Context
  return { ctx, create, sessions, status: (id: string, value: 'idle' | 'running') => status!({ agent: { id }, status: value }) }
}

const waitFor = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5)) }
async function seed(store: Store, tickets: Ticket[], triggers: Trigger[] = []) {
  for (const item of triggers) await store.table('triggers').put(item.id, item)
  for (const item of tickets) await store.table('tickets').put(item.id, item)
}
const deps = { git: async () => null, hints: () => [], reassess: vi.fn(), changed: () => {} }

describe('工单执行', () => {
  it('涉及代码的工单先建 worktree，会话列出、在 worktree 里、用「替我审批」；第一步是 fetch；交回就绪', async () => {
    const store = memoryStore()
    await patchState(store, { settings: { ...DEFAULT_SETTINGS, repos: [{ path: '/r' }] } })
    await seed(store, [ticket('t1', { repo: '/r', triggerIds: ['a'] })], [trigger('a')])
    const host = fakeHost(async (tools, text) => {
      expect(text).toContain('First run `git fetch` in the worktree.')
      expect(text).toContain('trigger_id: a')
      await tools.get('superagent_report')!.execute({ state: 'ready' })
    })
    const executor = new Executor(host.ctx, store, deps)
    executor.pump()
    await waitFor(() => store.table('tickets').get('t1')!.status === 'ready')
    expect(host.ctx.ftaiWorktrees.create).toHaveBeenCalledWith('/r', 'superagent/t1')
    expect(host.create).toHaveBeenCalledWith(expect.objectContaining({ title: '修复登录', meta: { cwd: join(worktreeRoot, 'superagent/t1') } }))
    expect(host.create.mock.calls[0]![0]).not.toHaveProperty('listed')
    expect(host.ctx.permissionPresets.set).toHaveBeenCalledWith('s1', TICKET_PRESET)
    expect(store.table('tickets').get('t1')).toMatchObject({ sessionId: 's1', worktree: { branch: 'superagent/t1' }, status: 'ready' })
  })

  it('仓库是应用里的项目时会话建在项目里，再换到 worktree；worktree 被删时不发、进卡住了', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { repo: '/r', triggerIds: ['a'] })], [trigger('a')])
    const host = fakeHost(async tools => { await tools.get('superagent_report')!.execute({ state: 'question' }) })
    host.ctx.workspaceRegistry.resolveByPath = vi.fn(async (path: string) => path === '/r' ? { id: 'w1' } : null) as never
    const executor = new Executor(host.ctx, store, deps)
    executor.pump()
    await waitFor(() => store.table('tickets').get('t1')!.status === 'waiting')
    const path = join(worktreeRoot, 'superagent/t1')
    expect(host.create.mock.calls[0]![0]).toMatchObject({ workspaceId: 'w1' })
    expect(host.create.mock.calls[0]![0]).not.toHaveProperty('meta')
    expect(host.ctx.workingDirectory.set).toHaveBeenCalledWith('s1', path)
    // 会话还开着时 worktree 没了：后续事件不交给会话（否则宿主把目录退回用户的仓库）
    rmSync(path, { recursive: true })
    await store.table('triggers').put('b', trigger('b'))
    await store.table('tickets').update('t1', current => ({ ...current, inbox: ['b'] }))
    executor.pump()
    await waitFor(() => store.table('tickets').get('t1')!.status === 'blocked')
    expect(store.table('tickets').get('t1')!.status).toBe('blocked')
    expect(host.sessions.get('s1')!.texts).toHaveLength(1)
  })

  it('同时执行 1 个时第二个新工单排队，转来的后续事件用预留的位置；一轮没交回结果记为受阻', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { createdAt: 1 }), ticket('t2', { createdAt: 2 }), ticket('t3', { status: 'waiting', sessionId: 'old', inbox: ['f'] })], [trigger('f', { ticketId: 't3' })])
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const host = fakeHost(() => gate)
    host.ctx.agents.resume = vi.fn(async (options: { setup(ctx: unknown, agent: unknown): void }) => host.create(options)) as never
    const executor = new Executor(host.ctx, store, deps, 1)
    executor.pump()
    await waitFor(() => host.sessions.size === 2 && store.table('tickets').get('t1')!.status === 'running' && store.table('tickets').get('t3')!.status === 'running')
    expect(store.table('tickets').get('t1')!.status).toBe('running')
    expect(store.table('tickets').get('t2')!.status).toBe('queued')
    expect(store.table('tickets').get('t3')).toMatchObject({ status: 'running', inbox: [] })
    expect([...host.sessions.values()].some(session => session.texts[0]!.startsWith('## Follow-up events'))).toBe(true)
    release()
    await waitFor(() => store.table('tickets').get('t2')!.status === 'blocked')
    expect(store.table('tickets').get('t1')).toMatchObject({ status: 'blocked', reportedAt: expect.any(Number) })
  })



  it('执行模型只用在新建的会话上；续上已有会话不传模型，会话保留自己的模型', async () => {
    const store = memoryStore()
    await patchState(store, { settings: { ...DEFAULT_SETTINGS, execModel: { provider: 'p', model: 'm' } } })
    await seed(store, [ticket('t1', { createdAt: 1 }), ticket('t2', { createdAt: 2, status: 'waiting', sessionId: 'old', inbox: ['f'] })], [trigger('f', { ticketId: 't2' })])
    const host = fakeHost(async tools => { await tools.get('superagent_report')!.execute({ state: 'question' }) })
    const resume = vi.fn(async (options: { setup(ctx: unknown, agent: unknown): void }) => host.create(options))
    host.ctx.agents.resume = resume as never
    new Executor(host.ctx, store, deps).pump()
    await waitFor(() => resume.mock.calls.length === 1 && host.create.mock.calls.length === 2)
    const fresh = host.create.mock.calls.map(call => call[0] as Record<string, unknown>).find(options => !('resumeSessionId' in options))
    expect(fresh).toMatchObject({ title: '修复登录', agentOptions: { provider: 'p', model: 'm' } })
    expect(resume.mock.calls[0]![0]).toMatchObject({ resumeSessionId: 'old' })
    expect(resume.mock.calls[0]![0]).not.toHaveProperty('agentOptions')
  })

  it('退回转来的事件：重新评估且不再转回来；工单自己的起因不能退回', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { triggerIds: ['a'], inbox: [] })], [trigger('a'), trigger('b')])
    const results: unknown[] = []
    const host = fakeHost(async tools => {
      results.push(await tools.get('superagent_handback')!.execute({ trigger_id: 'a', reason: '' }), await tools.get('superagent_handback')!.execute({ trigger_id: 'b', reason: '别的事' }))
      await tools.get('superagent_report')!.execute({ state: 'question' })
    })
    const executor = new Executor(host.ctx, store, deps)
    executor.pump()
    await waitFor(() => store.table('tickets').get('t1')!.status === 'waiting')
    expect(results).toEqual([{ handed_back: false }, { handed_back: true }])
    expect(store.table('triggers').get('b')).toMatchObject({ status: 'pending', ticketId: null, rejectedBy: ['t1'] })
    expect(deps.reassess).toHaveBeenCalled()
  })

  it('启动时补归档已结束、会话还没归档的工单；旧版本的失败、已停止改成卡住了', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { status: 'done', sessionId: 's-old1' }), ticket('t2', { status: 'done', sessionId: 's-old2' }),
      ticket('t3', { status: 'stopped' as never, sessionId: 's-old3', endedAt: 1 }), ticket('t4', { status: 'failed' as never }), ticket('t5', { status: 'queued', sessionId: 's-old5' })])
    const host = fakeHost(async () => {})
    host.ctx.agents.resume = vi.fn(async (options: { setup(ctx: unknown, agent: unknown): void }) => host.create(options)) as never
    await new Executor(host.ctx, store, deps).restore()
    expect(host.ctx.workspaceRegistry.archiveSession).toHaveBeenCalledTimes(1)
    expect(host.ctx.workspaceRegistry.archiveSession).toHaveBeenCalledWith('s-old1', { stopActivity: true })
    expect(store.table('tickets').get('t3')).toMatchObject({ status: 'blocked', endedAt: null })
    expect(store.table('tickets').get('t4')!.status).toBe('blocked')
    // 旧版本「继续」排着队的：没有工单说明可发，交给用户
    expect(store.table('tickets').get('t5')!.status).toBe('blocked')
  })

  it('建 worktree 失败也建会话：开在用户的仓库里，第一条消息写明报错', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { repo: '/r' })])
    const host = fakeHost(async tools => { await tools.get('superagent_report')!.execute({ state: 'blocked' }) })
    host.ctx.ftaiWorktrees.create = vi.fn(async () => { throw new Error('branch exists') }) as never
    new Executor(host.ctx, store, deps).pump()
    await waitFor(() => store.table('tickets').get('t1')!.status === 'blocked')
    expect(host.create).toHaveBeenCalledWith(expect.objectContaining({ meta: { cwd: '/r' } }))
    expect(host.sessions.get('s1')!.texts[0]).toContain('Creating the worktree for this ticket failed: branch exists')
    expect(store.table('tickets').get('t1')).toMatchObject({ sessionId: 's1', worktree: null })
  })

  it('会话建不起来：留在排队里，60 秒后再试', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1')])
    const host = fakeHost(async tools => { await tools.get('superagent_report')!.execute({ state: 'ready' }) })
    const create = host.create.getMockImplementation()!
    host.ctx.agents.create = vi.fn().mockRejectedValueOnce(new Error('not signed in')).mockImplementation(create) as never
    vi.useFakeTimers()
    try {
      const executor = new Executor(host.ctx, store, deps)
      executor.pump()
      await vi.advanceTimersByTimeAsync(10)
      executor.pump()
      await vi.advanceTimersByTimeAsync(10)
      expect(host.ctx.agents.create).toHaveBeenCalledTimes(1)
      expect(store.table('tickets').get('t1')).toMatchObject({ status: 'queued', sessionId: null })
      await vi.advanceTimersByTimeAsync(60_000)
    } finally {
      vi.useRealTimers()
    }
    await waitFor(() => store.table('tickets').get('t1')!.status === 'ready')
    expect(host.ctx.agents.create).toHaveBeenCalledTimes(2)
  })

  it('启动时续不上工单会话（模型清单还在加载）：60 秒后再续，续上后工具可用', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { status: 'ready', sessionId: 'old' })])
    const host = fakeHost(async () => {})
    host.ctx.agents.resume = vi.fn()
      .mockRejectedValueOnce(new Error('provider gateway is not available (loading)'))
      .mockImplementation(async (options: { setup(ctx: unknown, agent: unknown): void }) => host.create(options)) as never
    vi.useFakeTimers()
    try {
      await new Executor(host.ctx, store, deps).restore()
      expect(host.ctx.agents.resume).toHaveBeenCalledTimes(1)
      expect(host.sessions.size).toBe(0)
      await vi.advanceTimersByTimeAsync(60_000)
    } finally {
      vi.useRealTimers()
    }
    await waitFor(() => host.sessions.size === 1)
    expect(host.ctx.agents.resume).toHaveBeenCalledTimes(2)
    expect(host.sessions.get('s1')!.tools.has('superagent_report')).toBe(true)
    expect(store.table('tickets').get('t1')!.status).toBe('ready')
  })

  it('启动时一直续不上工单会话：试满 5 次不再试', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { status: 'ready', sessionId: 'gone' })])
    const host = fakeHost(async () => {})
    host.ctx.agents.resume = vi.fn(async () => { throw new Error('session not found') }) as never
    vi.useFakeTimers()
    try {
      await new Executor(host.ctx, store, deps).restore()
      await vi.advanceTimersByTimeAsync(60_000 * 20)
    } finally {
      vi.useRealTimers()
    }
    expect(host.ctx.agents.resume).toHaveBeenCalledTimes(5)
  })

  it('用户在会话里发消息：待我处理变进行中，一轮结束没交回状态变卡住了；执行器驱动的轮次不受影响', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { status: 'ready', sessionId: 'old' })])
    const host = fakeHost(async () => {})
    host.ctx.agents.resume = vi.fn(async (options: { setup(ctx: unknown, agent: unknown): void }) => host.create(options)) as never
    const executor = new Executor(host.ctx, store, deps)
    await executor.restore()
    host.status('old', 'running')
    await waitFor(() => store.table('tickets').get('t1')!.status === 'running')
    expect(store.table('tickets').get('t1')!.reportedAt).toBeNull()
    host.status('old', 'idle')
    await waitFor(() => store.table('tickets').get('t1')!.status === 'blocked')
    expect(store.table('tickets').get('t1')!.reportedAt).toEqual(expect.any(Number))
    // 别的会话的切换不认
    host.status('other', 'running')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(store.table('tickets').get('t1')!.status).toBe('blocked')
  })

  it('启动时工单的 worktree 已被删：会话照样续上、带着关口，工单进卡住了，后续事件不交付；终止时放手会话', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { status: 'ready', sessionId: 'old', repo: '/r', worktree: { path: join(worktreeRoot, 'gone'), branch: 'superagent/t1' } as never, inbox: ['b'] })], [trigger('b')])
    const host = fakeHost(async () => {})
    host.ctx.agents.resume = vi.fn(async (options: { setup(ctx: unknown, agent: unknown): void }) => host.create(options)) as never
    const executor = new Executor(host.ctx, store, deps)
    await executor.restore()
    expect(store.table('tickets').get('t1')).toMatchObject({ status: 'blocked', reportedAt: expect.any(Number), inbox: ['b'] })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(host.sessions.get('s1')!.texts).toHaveLength(0)
    expect(host.sessions.get('s1')!.guard).toBeDefined()
    expect(host.ctx.workingDirectory.set).not.toHaveBeenCalled()
    const owned = await host.create.mock.results[0]!.value
    await executor.terminate('t1')
    expect(owned.dispose).toHaveBeenCalled()
  })

  it('用户驱动的一轮里报完成：只改状态，归档与收尾推迟到下次启动', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { status: 'ready', sessionId: 'old', repo: '/r', worktree: { path: '/wt/x', branch: 'superagent/t1' } })])
    const host = fakeHost(async () => {})
    host.ctx.agents.resume = vi.fn(async (options: { setup(ctx: unknown, agent: unknown): void }) => host.create(options)) as never
    await new Executor(host.ctx, store, deps).restore()
    await host.sessions.get('s1')!.tools.get('superagent_report')!.execute({ state: 'done' })
    expect(store.table('tickets').get('t1')).toMatchObject({ status: 'done', endedAt: expect.any(Number) })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(host.ctx.workspaceRegistry.archiveSession).not.toHaveBeenCalled()
    // 下次启动：补归档，收尾 worktree（/wt/x 不存在：清掉记录，不再每次重试）
    await new Executor(host.ctx, store, deps).restore()
    expect(host.ctx.workspaceRegistry.archiveSession).toHaveBeenCalledWith('old', { stopActivity: true })
    expect(store.table('tickets').get('t1')!.worktree).toBeNull()
  })

  it('执行器驱动的一轮里报无需处理：这一轮跑完就归档', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1')])
    const host = fakeHost(async tools => { await tools.get('superagent_report')!.execute({ state: 'dropped' }) })
    new Executor(host.ctx, store, deps).pump()
    await waitFor(() => (host.ctx.workspaceRegistry.archiveSession as ReturnType<typeof vi.fn>).mock.calls.length > 0)
    expect(store.table('tickets').get('t1')!.status).toBe('dropped')
    expect(host.ctx.workspaceRegistry.archiveSession).toHaveBeenCalledWith('s1', { stopActivity: true })
  })

  it('终止：取消正在跑的一轮、记为已终止、归档；建议与排队中的也能终止', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1'), ticket('t2', { status: 'suggested' }), ticket('t3', { createdAt: 9 })])
    const host = fakeHost(() => new Promise<void>(() => {}))
    const executor = new Executor(host.ctx, store, deps, 1)
    executor.pump()
    await waitFor(() => store.table('tickets').get('t1')!.status === 'running')
    // 执行器驱动着的：取消这一轮，等它跑完再收尾；这里假会话的 cancel 不结束这一轮，所以只看取消与状态
    await executor.terminate('t1')
    expect(store.table('tickets').get('t1')).toMatchObject({ status: 'dismissed', endedAt: expect.any(Number) })
    expect(host.sessions.size).toBe(1)
    await executor.terminate('t2')
    await executor.terminate('t3')
    expect(store.table('tickets').get('t2')!.status).toBe('dismissed')
    expect(store.table('tickets').get('t3')!.status).toBe('dismissed')
    await expect(executor.terminate('t3')).rejects.toThrow()
    await expect(executor.accept('t2')).rejects.toThrow()
  })

  it('inbox 里存在已消失的 triggerId 时清理掉，不进入无限空转', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { status: 'ready', sessionId: 'old', inbox: ['missing-trigger'] })])
    const host = fakeHost(async () => {})
    const executor = new Executor(host.ctx, store, deps)
    executor.pump()
    await waitFor(() => store.table('tickets').get('t1')!.inbox.length === 0)
    expect(store.table('tickets').get('t1')!.inbox).toEqual([])
    expect(host.ctx.agents.resume).not.toHaveBeenCalled()
  })
})

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

/** 真实仓库：main 上一个提交，工单 worktree 在 superagent/t1 上。托管 worktree 的删除照 git 插件：删 worktree 与分支（-D）。 */
function gitFixture() {
  const root = mkdtempSync(join(tmpdir(), 'superagent-end-'))
  const repo = join(root, 'repo'), wt = join(root, 'wt')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  git(repo, 'config', 'user.email', 't@example.com'); git(repo, 'config', 'user.name', 't')
  writeFileSync(join(repo, 'a.txt'), 'main\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'main')
  git(repo, 'worktree', 'add', '-q', '-b', 'superagent/t1', wt, 'main')
  const remove = vi.fn(async (r: string, path: string, branch: string) => { git(r, 'worktree', 'remove', '--force', path); git(r, 'branch', '-D', branch) })
  const branches = () => git(repo, 'branch', '--format=%(refname:short)').split('\n')
  return { repo, wt, remove, branches, worktree: { path: wt, branch: 'superagent/t1' } }
}

async function terminated(fixture: ReturnType<typeof gitFixture>) {
  const store = memoryStore()
  await seed(store, [ticket('t1', { status: 'ready', sessionId: 's9', repo: fixture.repo, worktree: fixture.worktree })])
  const host = fakeHost(async () => {})
  host.ctx.ftaiWorktrees.remove = fixture.remove as never
  const executor = new Executor(host.ctx, store, deps)
  const changes = await executor.unappliedChanges('t1')
  await executor.terminate('t1')
  return { store, host, changes }
}

describe('结束时收尾 worktree', () => {
  it('没有新提交：直接终止，删 worktree 与分支', async () => {
    const fixture = gitFixture()
    const { store, host, changes } = await terminated(fixture)
    expect(changes).toEqual({ branch: 'superagent/t1', commits: 0, uncommitted: false })
    expect(fixture.remove).toHaveBeenCalledWith(fixture.repo, fixture.wt, 'superagent/t1', true)
    expect(fixture.branches()).toEqual(['main'])
    expect(store.table('tickets').get('t1')).toMatchObject({ status: 'dismissed', worktree: null })
    expect(host.ctx.workspaceRegistry.archiveSession).toHaveBeenCalledWith('s9', { stopActivity: true })
  })

  it('有没应用的提交和没提交的改动：先自动提交，删 worktree、留分支', async () => {
    const fixture = gitFixture()
    writeFileSync(join(fixture.wt, 'b.txt'), 'fix\n'); git(fixture.wt, 'add', '.'); git(fixture.wt, 'commit', '-qm', 'fix')
    writeFileSync(join(fixture.wt, 'c.txt'), 'wip\n')
    const { store, changes } = await terminated(fixture)
    expect(changes).toEqual({ branch: 'superagent/t1', commits: 1, uncommitted: true })
    expect(fixture.remove).not.toHaveBeenCalled()
    expect(existsSync(fixture.wt)).toBe(false)
    expect(fixture.branches()).toContain('superagent/t1')
    expect(git(fixture.repo, 'log', '-1', '--format=%s', 'superagent/t1')).toBe('superagent: uncommitted work when the ticket ended')
    expect(store.table('tickets').get('t1')!.worktree).toBeNull()
  })

  it('worktree 目录已被删掉：git 忘掉它、清掉记录，分支留着', async () => {
    const fixture = gitFixture()
    rmSync(fixture.wt, { recursive: true, force: true })
    const { store } = await terminated(fixture)
    expect(store.table('tickets').get('t1')!.worktree).toBeNull()
    expect(git(fixture.repo, 'worktree', 'list')).not.toContain(fixture.wt)
    expect(fixture.branches()).toContain('superagent/t1')
  })

  it('提交已 cherry-pick 到别的分支：算已应用，删分支', async () => {
    const fixture = gitFixture()
    writeFileSync(join(fixture.wt, 'b.txt'), 'fix\n'); git(fixture.wt, 'add', '.'); git(fixture.wt, 'commit', '-qm', 'fix')
    git(fixture.repo, 'cherry-pick', 'superagent/t1')
    const { changes } = await terminated(fixture)
    expect(changes!.commits).toBe(0)
    expect(fixture.branches()).toEqual(['main'])
  })
})

describe('对外写入的关口', () => {
  it('拒绝推送与写托管平台，放行只读、本地提交与纯本地文件工具', () => {
    for (const command of ['git push origin HEAD', 'git -C /r push', 'git -C "/my repo" -c a=b push', 'glab mr create --fill', 'glab -R ft/app mr create --fill', 'glab issue note 3 -m hi',
      'glab api -X POST projects/1/notes', 'glab api --method=POST projects/1/notes', 'glab api projects/1/notes -f body=hi', 'glab api projects/1/notes --raw-field=body=hi',
      'curl -X PUT https://g/api/v4/projects/1', 'curl --request=POST https://g/api/v4/projects/1',
      'gh pr create --fill', 'gh -R o/r pr create --fill', 'gh issue comment 3 -b hi', 'gh pr review 7 --approve', 'gh api -X PATCH repos/o/r/issues/1', 'gh api --method=PATCH repos/o/r/issues/1',
      'gh api repos/o/r/issues/1/comments -f body=hi', 'gh api repos/o/r/issues/1/comments --field=body=hi',
      'curl https://api.github.com/repos/o/r/issues -X POST', 'curl -d \'{}\' https://ghe/api/v3/repos/o/r/issues']) {
      expect(outboundGuard({ command }, 'bash'), command).toBeTruthy()
    }
    for (const command of ['git fetch', 'git status && git log', 'git commit -m "fix push notification"', 'git log --grep=push', 'git status\necho push',
      'glab mr view 3', 'glab api projects/1/issues', 'glab api -X GET projects/1/issues -f state=opened', 'curl https://g/api/v4/projects/1',
      'gh pr view 7', 'gh pr checkout 7', 'gh issue list', 'gh api repos/o/r/issues', 'gh api -X GET search/issues -f q=bug', 'curl https://api.github.com/repos/o/r']) {
      expect(outboundGuard({ command }, 'bash'), command).toBeUndefined()
    }
    // 编辑或搜索文档/源码时正文含 git push / gh pr create 不应被误拦
    expect(outboundGuard({ path: 'README.md', content: 'Never run git push or gh pr create' }, 'write')).toBeUndefined()
    expect(outboundGuard({ path: 'tools.ts', old_string: 'git push', new_string: 'git fetch' }, 'edit')).toBeUndefined()
    expect(outboundGuard({ pattern: 'glab mr create' }, 'grep')).toBeUndefined()
  })
})

describe('页面状态里的工单起因', () => {
  it('只带起因那一条的来源、作者、标题、时间、链接与类型，GitLab 带上 Issue / MR 的引用；不带正文', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { triggerIds: ['a'], inbox: [] })], [trigger('a', { ticketId: 't1', at: 1 }), trigger('b', { ticketId: 't1', at: 2 })])
    const view = snapshot(store, [], [], '/inbox').tickets.find(item => item.id === 't1')!
    expect(view.origin).toEqual({ source: 'git', author: '李四', title: 'p #1', at: 1, url: null, kind: 'assigned', git: { ref: 'p#1', target: 'issue', kind: 'todo' } })
  })

  it('GitHub 的 PR 引用写 #，评论之外的事件算通知', async () => {
    const store = memoryStore()
    await seed(store, [ticket('t1', { triggerIds: ['git:gh:review:3'] }), ticket('t2', { triggerIds: ['git:gh:notification:n1:5'] })], [
      trigger('git:gh:review:3', { ticketId: 't1', thread: 'git:gh:o/r!7' }), trigger('git:gh:notification:n1:5', { ticketId: 't2', thread: 'git:gh:o/r!7' }),
    ])
    const hosts = [{ host: 'gh', platform: 'github' as const, account: 'me', source: 'token' as const, error: null }]
    const { tickets } = snapshot(store, hosts, [], '/inbox')
    expect(tickets.find(item => item.id === 't1')!.origin!.git).toEqual({ ref: 'o/r#7', target: 'pr', kind: 'comment' })
    expect(tickets.find(item => item.id === 't2')!.origin!.git).toEqual({ ref: 'o/r#7', target: 'pr', kind: 'notification' })
  })
})
