import type { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import type { SessionEvent, ToolExecution, UserContent } from '@ftai/plugin-sdk/host'
import type { MainChat } from '../src/chat.ts'
import { Desk, findMessages } from '../src/desk.ts'
import { Executor } from '../src/executor.ts'
import { newsInput } from '../src/prompts.ts'
import { applyRoute } from '../src/routing.ts'
import { DEFAULT_SETTINGS } from '../src/settings.ts'
import { patchState, state } from '../src/store.ts'
import type { Ticket, Trigger } from '../src/types.ts'
import { memoryStore } from './memory-store.ts'

const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({
  id, title: id, status: 'ready', createdAt: 0, updatedAt: 5, activeAt: Date.now(), endedAt: null, triggerIds: [], threads: [], judgment: '',
  repo: null, sessionId: `s-${id}`, worktree: null, reportedAt: 5, inbox: [], ...extra,
})
const trigger = (id: string, extra: Partial<Trigger> = {}): Trigger => ({
  id, source: 'chat', thread: id, at: 1, author: '李四', title: '前端群', text: '流水线失败', url: null, kind: 'mention', priority: 'high', threadIsTask: false,
  status: 'ignored', ticketIds: [], rejectedBy: [], ...extra,
})
interface Tool { name: string; execute(args: unknown): Promise<unknown> }
type Message = { source: Record<string, unknown>; content: UserContent[] }

/** 来源全关着的宿主；`turn` 是工单会话每一轮里模型做的事。 */
function setup(turn: (tools: Map<string, Tool>) => Promise<void> | void = () => {}) {
  const store = memoryStore(), sent: Message[] = [], deleted: string[] = []
  const open = async ({ resumeSessionId, setup: prepare }: { resumeSessionId?: string; setup(ctx: unknown): void }) => {
    const tools = new Map<string, Tool>()
    prepare({ tools: { register: (tool: Tool) => tools.set(tool.name, tool), restrict() {}, guard() {} }, systemPrompt: { section() {}, context() {} }, on() {} })
    const send = async (message: Message) => { sent.push(message); if (message.source.kind !== 'note') await turn(tools) }
    return { agent: { id: resumeSessionId ?? 'fresh', status: Promise.resolve('idle'), session: { readEvents: async () => [] }, inject: async (message: Message) => { sent.push(message) }, steer: send, followup: send, whenIdle: async () => {}, cancel: async () => {} }, dispose: async () => {} }
  }
  const home = {
    on() {}, logger: { warn() {} }, agents: { create: open, resume: open }, permissionPresets: { set: async () => {} }, ftaiConfiguredModels: { get: async () => null },
    sessionQuery: { readSession: async () => ({ events: [] }) }, workspaceRegistry: { archiveSession: async () => {}, unarchiveSession: async () => {} },
    sessionLog: { delete: async (id: string) => { deleted.push(id) } },
  } as unknown as Context
  const executor = new Executor(home, store, { memory: async () => '', memoryTools: () => [], memoryRoot: '/none', git: async () => null, hints: () => [], blockedTools: () => new Map<string, string>(), repos: async () => new Map<string, string>(), projects: async () => new Map<string, string>(), appData: '/data/host', reassess() {}, changed() {} })
  const desk = new Desk(home, store, { executor: async () => executor, repos: async () => new Map([['/r', 'g/r']]) })
  return { store, executor, desk, sent, deleted, get: (id: string) => store.table('tickets').get(id)!, seed: async (...items: Ticket[]) => { for (const item of items) await store.table('tickets').put(item.id, item) } }
}
const file = { type: 'file', attachment: { attachmentId: 'f', name: 'a.pdf', bytes: 1 } } as unknown as UserContent
/** 主对话里用户刚说了这句话的一轮；`kind` 换成别的就不是用户发起的。 */
const says = (text: string, kind = 'user') => ({ agent: { id: 'main', session: { readEvents: async () => [{ type: 'user/message', seq: 1, time: 1, data: { id: 'm', source: { kind }, content: [{ type: 'text', text }, file] } }] as unknown as SessionEvent[] } } }) as unknown as ToolExecution

describe('在主对话里交代任务', () => {
  it('来源全关、只观察时也直接开工，原话与附件一起送到，不重复送', async () => {
    const { desk, sent, store, get } = setup(async tools => { await tools.get('superagent_report')!.execute({ state: 'ready' }) })
    const { ticket_id: id } = await desk.start({ title: '查登录', summary: '查明登录慢的原因' }, says('查一下登录为什么慢'))
    await expect.poll(() => get(id).status).toBe('ready')
    expect(state(store).settings.mode).toBe('observe')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.content.slice(1)).toEqual([{ type: 'text', text: '查一下登录为什么慢' }, file])
    expect(get(id)).toMatchObject({ byUser: true, request: [], repo: null })
  })

  it('不在用户发起的一轮里、仓库不在应用里时不开', async () => {
    const { desk, store } = setup()
    await expect(desk.start({ title: 't', summary: 's' }, says('查一下', 'superagent-chat'))).rejects.toThrow()
    await expect(desk.start({ title: 't', summary: 's', repo: '/elsewhere' }, says('查一下'))).rejects.toThrow()
    expect([...store.table('tickets').entries()]).toEqual([])
  })
})

describe('在主对话里管理工单', () => {
  it('没开工就收起的再执行：开工说明带上收起的原因，不留作处理结果', async () => {
    const { executor, sent, get, seed } = setup()
    await seed(ticket('a', { status: 'dropped', sessionId: null, byUser: true, done: ['d8017be5 已经做了'] }))
    await executor.accept('a')
    await expect.poll(() => get('a').status).toBe('blocked')
    expect(JSON.stringify(sent[0]!.content)).toContain('as not needed: d8017be5 已经做了')
    expect(get('a').done).toBeNull()
  })

  it('助理自己挑的头一次一律拒绝，用户下一轮回应后才动', async () => {
    const { desk, get, seed } = setup()
    await seed(ticket('a'))
    const answer = says('不用管这些'), input = { action: 'leave', chosen_by: 'you', ticket_ids: ['a'] } as const
    await expect(desk.act({ ...input, ticket_ids: ['a'] }, answer)).rejects.toThrow()
    expect(get('a').status).toBe('ready')
    const after = async (args: object) => {
      const events = [{ type: 'tool/call', data: { name: 'superagent_ticket_act', arguments: JSON.stringify(args) } }, { type: 'turn/end', data: {} }, ...await answer.agent.session.readEvents()] as SessionEvent[]
      return desk.act({ ...input, ticket_ids: ['a'] }, { agent: { id: 'main', session: { readEvents: async () => events } } } as unknown as ToolExecution)
    }
    await expect(after({ chosen_by: 'user' })).rejects.toThrow()
    await after({ chosen_by: 'you' })
    expect(get('a').status).toBe('dismissed')
  })

  it('逐张操作，一张不成不影响其余；来源全关时不能执行消息来的提议；助理主动开口的一轮不能操作', async () => {
    const { desk, get, seed } = setup()
    await seed(ticket('a', { inbox: ['m'], news: { at: 1 } }), ticket('c', { status: 'suggested', sessionId: null }))
    await expect(desk.act({ action: 'leave', chosen_by: 'user', ticket_ids: ['a'] }, says('不用管', 'superagent-chat'))).rejects.toThrow()
    const { results } = await desk.act({ action: 'leave', chosen_by: 'user', ticket_ids: ['x', 'a'] }, says('不用管了'))
    expect(results.map(item => item.ok)).toEqual([false, true])
    expect(get('a')).toMatchObject({ status: 'dismissed', inbox: [], news: null, endedAt: expect.any(Number) })
    expect((await desk.act({ action: 'start', chosen_by: 'user', ticket_ids: ['c'] }, says('执行'))).results[0]!.ok).toBe(false)
  })

  it('转达：背景与原话分开，清掉选项；没开工的先记着；收起了的照样接着做', async () => {
    const { desk, get, seed, sent } = setup()
    await seed(ticket('a', { options: ['合到 main'], news: { at: 1 } }), ticket('c', { status: 'suggested', sessionId: null }), ticket('e', { status: 'done', endedAt: 1 }))
    const { results } = await desk.act({ action: 'reply', chosen_by: 'user', ticket_ids: ['a', 'c', 'e'], context: '指合并到哪个分支' }, says('第二个，合到 dev'))
    expect(results.map(item => item.ok)).toEqual([true, true, true])
    expect(sent.map(message => message.source.kind)).toEqual(['superagent-ticket', 'user', 'superagent-ticket', 'user'])
    expect(sent[1]).toMatchObject({ content: [{ text: '第二个，合到 dev' }, file], source: { forwardedFrom: 'main' } })
    expect(get('a')).toMatchObject({ options: null, news: null })
    expect(get('c')).toMatchObject({ status: 'suggested', request: [{ type: 'text' }, { text: '第二个，合到 dev' }, file] })
  })
})

describe('结果要不要告诉用户', () => {
  const after = async (input: object, extra: Partial<Ticket> = {}) => {
    const { executor, store, get, seed } = setup(async tools => { await tools.get('superagent_report')!.execute({ subtitle: '改好了', ...input }) })
    await patchState(store, current => ({ settings: { ...current.settings, feeds: { git: true } } }))
    await store.table('triggers').put('e', trigger('e', { status: 'routed', ticketIds: ['a'] }))
    await seed(ticket('a', { inbox: ['e'], ...extra }))
    executor.pump()
    await expect.poll(() => get('a').reportedAt).toBeGreaterThan(5)
    return get('a')
  }

  it('有进展的说，并记进度；没变化的不说，也不算互动', async () => {
    expect(await after({ state: 'ready' })).toMatchObject({ news: { at: expect.any(Number) }, subtitle: '改好了', progress: [{ text: '改好了' }] })
    const same = await after({ state: 'ready', unchanged: true, subtitle: '没有变化' }, { subtitle: '等你确认', options: ['合到 main'] })
    expect(same.news).toBeUndefined()
    expect(same).toMatchObject({ subtitle: '等你确认', options: ['合到 main'] })
    expect(same.progress).toBeUndefined()
  })

  it('只答疑、没推进的不记进度，副标题沿用', async () => {
    const before = { subtitle: '等你确认', progress: [{ at: 1, text: '等你确认' }] }
    expect(await after({ state: 'ready', subtitle: undefined }, before)).toMatchObject(before)
    expect(await after({ state: 'ready', moved_on: false, subtitle: '已解释原因' }, before)).toMatchObject(before)
    expect((await after({ state: 'ready', subtitle: '等你确认' }, before)).progress).toHaveLength(1)
    // 收起后不再写着等用户处理
    expect(await after({ state: 'dropped', subtitle: undefined }, before)).toMatchObject({ subtitle: null, progress: before.progress })
  })

  it('查明不用处理的：从没提过的不说，提过的说', async () => {
    expect((await after({ state: 'dropped' })).news).toBeNull()
    expect((await after({ state: 'dropped' }, { toldAt: 1 })).news).toBeTruthy()
    // 不是用户这一轮说的，不能记成不再跟进
    expect((await after({ state: 'dropped', muted: true })).status).toBe('dropped')
  })
})

describe('在主对话里说进展', () => {
  it('没开工就收起的说明不是自己做的；开过工的照常说结果', () => {
    const text = (sessionId: string | null) => newsInput(ticket('a', { status: 'dropped', sessionId }), [], null)
    expect([null, 's'].map(id => text(id).includes('never that you did it'))).toEqual([true, false])
  })

  const run = async (results: string[], during: (store: ReturnType<typeof setup>) => Promise<unknown> | void = () => {}) => {
    const all = setup(), asked: string[] = []
    await all.seed(ticket('a', { news: { at: 1 } }), ticket('b'), ticket('c', { news: { at: 2 } }), ticket('d', { status: 'running', news: { at: 1 } }))
    await all.desk.speak({ say: async (text: string) => { asked.push(text.match(/superagent-ticket\n(\w+)/)![1]!); await during(all); return results.shift() ?? 'sent' } } as unknown as MainChat)
    return { asked, a: all.get('a'), c: all.get('c') }
  }

  it('一张一条，从早到晚；说过的不再说', async () => {
    const { asked, a, c } = await run([])
    expect(asked).toEqual(['a', 'c'])
    expect([a, c]).toMatchObject([{ news: null, toldAt: 1 }, { news: null, toldAt: 2 }])
  })

  it('用户说话了就停下，剩下的留着', async () => {
    const { asked, a, c } = await run(['sent', 'later'])
    expect(asked).toEqual(['a', 'c'])
    expect([a.news, c.news]).toEqual([null, { at: 2 }])
  })

  it('说的时候又变了：留着，下次说最新的', async () => {
    const { asked, a } = await run([], ({ store, get }) => store.table('tickets').put('a', { ...get('a'), news: { at: 9 } }) as never)
    expect(asked).toEqual(['a', 'c'])
    expect(a).toMatchObject({ news: { at: 9 }, toldAt: 1 })
  })
})

describe('升级说明', () => {
  it('没说成的留着，说成了才清掉', async () => {
    const { desk, store } = setup()
    const speak = (result: string, now: number) => desk.speak({ say: async () => result } as unknown as MainChat, now)
    await patchState(store, { notice: { waiting: 2 } })
    await speak('failed', Date.now())
    expect(state(store).notice).toEqual({ waiting: 2 })
    await speak('sent', Date.now() + 3600_000)
    expect(state(store).notice).toBeNull()
  })
})

describe('删掉正在做的工单', () => {
  it('会话是这一轮里才建的也一起删，不留记录；由它自己的对话引起时不会卡住', async () => {
    let remove = async () => {}
    const { desk, executor, store, deleted } = setup(() => remove())
    remove = async () => { for (const [id] of store.table('tickets').entries()) await executor.destroy(id) }
    await desk.start({ title: '查登录', summary: '查明原因' }, says('查一下'))
    await expect.poll(() => [...store.table('tickets').entries()]).toEqual([])
    expect(deleted).toEqual(['fresh'])
  })
})

describe('追问原因', () => {
  it('忽略的理由随消息存下，按词查得到，从新到旧', async () => {
    const { store } = setup()
    const settings = { ...DEFAULT_SETTINGS, feeds: { git: true } }
    await patchState(store, { settings })
    await store.table('triggers').put('a', trigger('a', { source: 'git', status: 'evaluating', at: 1 }))
    await applyRoute(store, settings, new Set(['a']), [{ trigger_id: 'a', kind: 'ignore', reason: '分支流水线，不涉及你' }], 9)
    const all = [store.table('triggers').get('a')!, trigger('b', { at: 2, author: '王五', text: '开会' }), trigger('c', { at: 3, status: 'routed', ticketIds: ['t'] })]
    expect(findMessages(all, () => undefined, { text: '李四 流水线' }).map(item => item.outcome)).toEqual(['ticket', 'ignored'])
    expect(findMessages(all, () => undefined, { text: '流水线', outcome: 'ignored' })).toMatchObject([{ reason: '分支流水线，不涉及你', tickets: [] }])
    expect(findMessages(all, () => '修流水线', { outcome: 'ticket' })).toMatchObject([{ tickets: ['修流水线'], reason: null }])
  })

  it('旧版留下的状态按没判断过算，不影响其余的', () => {
    const all = [trigger('old', { at: 2, status: 'unfinished' as Trigger['status'] }), trigger('new')]
    expect(findMessages(all, () => undefined, {}).map(item => item.outcome)).toEqual(['not assessed', 'ignored'])
    expect(findMessages(all, () => undefined, { outcome: 'not assessed' })).toHaveLength(1)
  })
})
