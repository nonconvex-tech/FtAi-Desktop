import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@ftai/plugin-sdk/host'
import { Account } from '../src/account.ts'
import { contextTokens, MainChat } from '../src/chat.ts'
import { accountSlot, MemoryStore } from '../src/memory.ts'
import { patchState, state } from '../src/store.ts'
import { chatGuard, ticketGuard } from '../src/tools.ts'
import { memoryStore } from './memory-store.ts'

/** 只有开会话这几个服务；`fail` 是续会话时报的错误码。 */
function setup(user: string | null, fail?: () => string | undefined) {
  let made = 0
  /** 每一轮认领到的消息：同宿主，插话一起认领，排队的单独成一轮、排在插话后面。 */
  const turns: { content: unknown; source: Record<string, unknown> }[][] = []
  const step: { content: unknown; source: Record<string, unknown> }[] = []
  const listeners: Record<string, (...args: never[]) => void> = {}
  const tools = new Map<string, { execute(args: unknown, exec?: unknown): Promise<unknown> }>()
  let guard: (execution: { name: string; arguments: unknown }) => unknown = () => undefined
  /** 主动开口的一轮里模型写了什么、期间某个工具让不让用。 */
  const speech: { text: string; refused: unknown } = { text: '合并请求已合并', refused: null }
  const agentCtx = {
    tools: { register: (tool: { name: string; execute(args: unknown): Promise<unknown> }) => tools.set(tool.name, tool), restrict() {}, guard: (next: typeof guard) => { guard = next } }, systemPrompt: { section() {}, context() {} },
    on: (name: string, listener: (...args: never[]) => void) => { listeners[name] = listener },
  }
  const emit = (name: string, ...args: unknown[]) => listeners[name]!(...args as never[])
  const reply = (text: string) => { emit('session/event', null, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }) }
  const open = async ({ resumeSessionId, setup }: { resumeSessionId?: string; setup(ctx: unknown): void }) => {
    const code = resumeSessionId && fail?.()
    if (code) throw Object.assign(new Error(code), { code })
    setup(agentCtx)
    const id = resumeSessionId ?? `chat-${String(++made)}`
    const run = () => { if (step.length) turns.push(step.splice(0)) }
    return { agent: {
      id,
      inject: async (message: never) => { step.push(message) },
      steer: async (message: never) => { step.push(message); run() },
      followup: async (message: never) => {
        run(); turns.push([message])
        if ((message as { source: { kind: string } }).source.kind !== 'superagent-chat') return
        speech.refused = guard({ name: 'superagent_ticket_act', arguments: {} })
        if (speech.text) reply(speech.text)
        emit('agent/status', { agent: { id }, status: 'idle' })
      },
      status: Promise.resolve('idle'), whenIdle: async () => {},
    }, dispose: async () => {} }
  }
  const home = { logger: { warn() {} }, agents: { create: open, resume: open }, permissionPresets: { set: async () => {} }, ftaiConfiguredModels: { get: async () => null }, ftaiAccount: { currentUserId: async () => user } } as unknown as Context
  const store = memoryStore()
  const account = new Account(home, new MemoryStore(mkdtempSync(join(tmpdir(), 'superagent-chat-'))), () => {})
  const create = () => new MainChat(home, store, account, { changed() {}, desk: null as never, projects: async () => [], sources: async () => [] })
  return { store, account, create, turns, tools, emit, reply, speech, guard: (name: string) => guard({ name, arguments: {} }), chat: create() }
}

describe('主对话', () => {
  it('每个账户一段：换账户换一段，换回来还是原来的；重启后续上同一段', async () => {
    const { chat, account, create } = setup('a')
    const first = (await chat.open()).agent.id
    account.switched('b')
    await chat.switched()
    expect(chat.view().sessionId).toBeNull()
    expect((await chat.open()).agent.id).not.toBe(first)
    account.switched('a')
    await chat.switched()
    expect((await chat.open()).agent.id).toBe(first)
    await chat.dispose()
    expect((await create().open()).agent.id).toBe(first)
  })

  it('续不上时不丢掉原来那段；会话确实没了才新建', async () => {
    let code: string | undefined
    const { chat, create, store } = setup('a', () => code)
    const first = (await chat.open()).agent.id
    code = 'provider/unavailable'
    await expect(create().open()).rejects.toThrow()
    expect(state(store).chats[accountSlot('a')]!.sessionId).toBe(first)
    code = 'session/not-found'
    expect((await create().open()).agent.id).not.toBe(first)
  })

})

describe('主动开口', () => {
  it('期间不许用工具；没写出内容不算说过；不用说了就不开口', async () => {
    const { chat, speech, guard, turns } = setup('a')
    await chat.open()
    expect(await chat.say('变化')).toBe('sent')
    expect(chat.view().used).toBe(true)
    expect([!!speech.refused, guard('superagent_ticket_act')]).toEqual([true, undefined])
    expect(await chat.say('变化', () => false)).toBe('skipped')
    expect(turns).toHaveLength(1)
    speech.text = ''
    expect(await chat.say('又变了')).toBe('failed')
  })

  it('用户刚说过话时等一等', async () => {
    const { chat, emit, turns } = setup('a')
    await chat.open()
    emit('session/event', null, { type: 'user/message', data: { source: { kind: 'user' } } })
    expect(await chat.say('变化')).toBe('later')
    expect(turns).toEqual([])
  })
})

describe('主对话的选项', () => {
  it('回复写完才给出；点选的带标记；再跑起来就清掉', async () => {
    const { chat, tools, emit, reply, turns, store } = setup('a')
    await chat.open()
    await tools.get('superagent_chat_options')!.execute({ options: ['全部结束', '暂不结束'] })
    expect(chat.view().options).toBeNull()
    reply('这两件可以结束')
    emit('agent/status', { agent: { id: 'x' }, status: 'idle' })
    await expect.poll(() => chat.view().options).toEqual(['全部结束', '暂不结束'])
    await chat.answer(0)
    expect(turns.at(-1)![0]).toMatchObject({ content: [{ text: '全部结束' }], source: { kind: 'user', picked: true } })
    expect(chat.view().options).toBeNull()
    await expect(chat.answer(0)).rejects.toThrow()
    await patchState(store, current => ({ chats: { [accountSlot('a')]: { ...current.chats[accountSlot('a')], options: ['好'] } } }))
    emit('agent/status', { agent: { id: 'x' }, status: 'running' })
    await expect.poll(() => chat.view().options).toBeNull()
  })
})

it('上下文长度含缓存部分', () => {
  const event = (usage?: unknown) => ({ type: 'assistant/message', data: { usage } }) as unknown as SessionEvent
  expect(contextTokens(event({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 100 }))).toBe(115)
  expect(contextTokens(event())).toBeNull()
})

it('关口：主记忆只读、不对外发布、不直接动记忆文件；工单照常写项目记忆，用户要求时能推送', async () => {
  const root = '/data/memory', asked = (value: boolean) => async () => value
  for (const [name, args] of [['memory_write', { scope: 'account' }], ['memory_read', {}], ['bash', { command: 'git push' }], ['bash', { command: `cat ${root}/local/user.md` }]] as const) expect(chatGuard(args, name, root), name).toBeTruthy()
  for (const [name, args] of [['memory_read', { scope: 'account' }], ['superagent_sources', {}], ['bash', { command: 'ls' }]] as const) expect(chatGuard(args, name, root), name).toBeUndefined()
  expect(await ticketGuard({ scope: 'account' }, 'memory_write', root, asked(false))).toBeTruthy()
  expect(await ticketGuard({ scope: 'project' }, 'memory_write', root, asked(false))).toBeUndefined()
  expect(await ticketGuard({}, 'superagent_source_enable', root, asked(false))).toBeTruthy()
  expect(await ticketGuard({ command: 'git push' }, 'bash', root, asked(false))).toBeTruthy()
  expect(await ticketGuard({ command: 'git push' }, 'bash', root, asked(true))).toBeUndefined()
  expect(await ticketGuard({}, 'superagent_memory', root, asked(false))).toBeUndefined()
})
