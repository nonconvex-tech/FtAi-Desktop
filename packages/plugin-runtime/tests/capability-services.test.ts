import { Context } from 'cordis'
import { UserQuestionError, WebError, type CommandsService, type SkillsService, type UserQuestionsService, type WebService } from '@ftai/plugin-host-api'
import { describe, expect, it, vi } from 'vitest'
import { ProtocolError } from '../src/connection.ts'
import { answerOf, commandsService, skillsService, userQuestionsService, webService } from '../src/capability-services.ts'
import type { HostPort } from '../src/services.ts'

/** 假宿主：按「服务.方法」给答复（函数则按参数算出，抛错即宿主答复错误），记下调用与注册。 */
function fakeHost(replies: Record<string, unknown>) {
  const calls: unknown[][] = []
  const registrations: { service: string; method: string; args: unknown[]; plugin: string | undefined; callback: ((input: unknown, signal: AbortSignal) => unknown) | undefined; disposed: boolean }[] = []
  const host: HostPort = {
    async call(service, method, args, plugin) {
      calls.push([`${service}.${method}`, args, plugin])
      const reply = replies[`${service}.${method}`]
      return typeof reply === 'function' ? await (reply as (...args: unknown[]) => unknown)(...args) : reply
    },
    register(service, method, args, plugin, callback) {
      const registration = { service, method, args, plugin, callback, disposed: false }
      registrations.push(registration)
      return Object.assign(() => { registration.disposed = true }, { ready: Promise.resolve(replies[`${service}.${method}`] as undefined) })
    },
    async *stream(service, method, args, plugin, signal) {
      calls.push([`${service}.${method}`, args, plugin, signal])
      const reply = replies[`${service}.${method}`]
      yield* (reply as (signal: AbortSignal | undefined) => AsyncIterable<unknown>)(signal)
    },
    pluginOf: (ctx: Context) => ctx.fiber.name,
  }
  return { host, calls, registrations }
}

interface Services { userQuestions: UserQuestionsService; web: WebService; skills: SkillsService; commands: CommandsService }

const AGENT = { id: 'agent-1' } as never

/** 在真的 cordis 上下文里提供服务，交给名为 consumer 的插件用；返回它的 fiber（撤销它即撤销它的注册）。 */
async function consume(host: HostPort, use: (services: Services) => Promise<void>, agentOf: () => string | undefined = () => undefined) {
  const root = new Context()
  await Promise.all([
    root.plugin(userQuestionsService(host)),
    root.plugin(webService(host)),
    root.plugin(skillsService(host, agentOf)),
    root.plugin(commandsService(host, { agentOf, handle: () => AGENT, runAs: (_agent, operation) => operation() })),
  ])
  let failure: unknown
  const fiber = root.plugin({
    name: 'consumer',
    inject: ['userQuestions', 'web', 'skills', 'commands'],
    async apply(ctx: Context) {
      try {
        await use(ctx as unknown as Services)
      } catch (error) {
        failure = error
      }
    },
  })
  await fiber
  if (failure !== undefined) throw failure
  return fiber
}

const question = { id: 'q', question: 'Which one?' }
const answers = { answers: [{ id: 'q', selected: ['A'] }] }

describe('ctx.userQuestions', () => {
  it('ask 取流的第一条，错误码翻成 UserQuestionError', async () => {
    const { host, calls } = fakeHost({
      'userQuestions.ask': async function* () { yield answers },
    })
    await consume(host, async ({ userQuestions }) => {
      expect(await userQuestions.ask({ sessionId: 's', questions: [question] })).toEqual(answers)
    })
    // `signal` 不进请求
    expect(calls[0]!.slice(0, 3)).toEqual(['userQuestions.ask', [{ sessionId: 's', questions: [question] }], 'consumer'])
  })

  it('宿主的错误码翻成同名错误类，协议自己的失败原样抛', async () => {
    const { host } = fakeHost({
      'userQuestions.ask': (signal: unknown) => (async function* () {
        void signal
        throw new ProtocolError('ASK_CANCELLED', 'The user dismissed the question.')
      })(),
      'userQuestions.answer': () => { throw new ProtocolError('disconnected', 'plugin process exited') },
    })
    await consume(host, async ({ userQuestions }) => {
      const failed = await userQuestions.ask({ questions: [question] }).catch((error: unknown) => error)
      expect(failed).toBeInstanceOf(UserQuestionError)
      expect((failed as UserQuestionError).code).toBe('ASK_CANCELLED')
      const lost = await userQuestions.answer('s', 'c', answers).catch((error: unknown) => error)
      expect(lost).toBeInstanceOf(ProtocolError)
    })
  })

  it('中止：已经中止的不发请求，等待中的以 ASK_ABORTED 拒绝', async () => {
    const { host, calls } = fakeHost({
      'userQuestions.ask': (signal: AbortSignal) => (async function* () {
        await new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new ProtocolError('cancelled', 'gone'))) })
      })(),
    })
    await consume(host, async ({ userQuestions }) => {
      const done = new AbortController()
      done.abort()
      await expect(userQuestions.ask({ questions: [question], signal: done.signal })).rejects.toMatchObject({ code: 'ASK_ABORTED' })
      expect(calls).toEqual([])
      const controller = new AbortController()
      const waiting = userQuestions.ask({ questions: [question], signal: controller.signal })
      controller.abort()
      await expect(waiting).rejects.toMatchObject({ name: 'UserQuestionError', code: 'ASK_ABORTED' })
    })
  })

  it('流没有给出回答时算没有人应答', async () => {
    const { host } = fakeHost({ 'userQuestions.ask': async function* () {} })
    await consume(host, async ({ userQuestions }) => {
      await expect(userQuestions.ask({ questions: [question] })).rejects.toMatchObject({ code: 'NO_PROVIDER' })
    })
  })

  it('瀑布的结论翻成 next() 的结果', () => {
    expect(answerOf({ kind: 'answered', answers: answers.answers })).toEqual(answers)
    expect(() => answerOf({ kind: 'dismissed' })).toThrow(expect.objectContaining({ name: 'UserQuestionError', code: 'ASK_CANCELLED' }))
    expect(() => answerOf({ kind: 'unavailable' })).toThrow(expect.objectContaining({ code: 'NO_PROVIDER' }))
  })
})

describe('ctx.userQuestions 的生命周期', () => {
  it('调用方撤销时丢掉流，卡片撤回', async () => {
    const dropped = Promise.withResolvers<void>()
    const { host } = fakeHost({
      'userQuestions.ask': (signal: AbortSignal) => (async function* () {
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { dropped.resolve(); resolve() }, { once: true }) })
      })(),
    })
    let asking: Promise<unknown> | undefined
    const fiber = await consume(host, async ({ userQuestions }) => {
      asking = userQuestions.ask({ sessionId: 's1', questions: [] })
      asking.catch(() => {})
    })
    await (fiber as unknown as { dispose(): unknown }).dispose()
    await dropped.promise
    await expect(asking).rejects.toBeDefined()
  })
})

describe('ctx.web', () => {
  it('搜索与抓取分别到两个宿主服务，错误码翻成 WebError', async () => {
    const { host, calls } = fakeHost({
      'webSearch.search': () => { throw new ProtocolError('WEB_PROVIDER_CREDENTIAL_MISSING', 'sign in') },
      'web.fetch': { url: 'https://a/', statusCode: 404, body: { kind: 'text', content: 'x' }, truncated: false },
    })
    await consume(host, async ({ web }) => {
      const failed = await web.search({ query: 'q', maxResults: 3 }).catch((error: unknown) => error)
      expect(failed).toBeInstanceOf(WebError)
      expect(failed).toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING', message: 'sign in' })
      // 非 2xx 是结果，不抛错
      expect((await web.fetch({ url: 'https://a/' })).statusCode).toBe(404)
    })
    expect(calls.map((call) => call[0])).toEqual(['webSearch.search', 'web.fetch'])
  })

  it('中止时抛 signal.reason，协议自己的失败原样抛', async () => {
    const { host } = fakeHost({ 'web.fetch': () => { throw new ProtocolError('unavailable', 'service gone') } })
    await consume(host, async ({ web }) => {
      const controller = new AbortController()
      controller.abort(new Error('stopped'))
      await expect(web.fetch({ url: 'https://a/' }, controller.signal)).rejects.toThrow('stopped')
      const lost = await web.fetch({ url: 'https://a/' }).catch((error: unknown) => error)
      expect(lost).toBeInstanceOf(ProtocolError)
    })
  })
})

describe('ctx.skills', () => {
  const skill = { name: 'plug-skill', description: 'd', source: 'runtime', content: 'body' }

  it('读取：cwd 传给宿主，signal 不传，没有时是 undefined', async () => {
    const { host, calls } = fakeHost({ 'skills.list': [], 'skills.snapshot': { skills: [], complete: true }, 'skills.get': null })
    await consume(host, async ({ skills }) => {
      expect(await skills.list({ cwd: '/repo', signal: new AbortController().signal })).toEqual([])
      expect((await skills.snapshot()).complete).toBe(true)
      expect(await skills.get('x', { cwd: '/repo' })).toBeUndefined()
    })
    expect(calls.map((call) => call.slice(0, 2))).toEqual([['skills.list', ['/repo']], ['skills.snapshot', [null]], ['skills.get', ['x', '/repo']]])
  })

  it('注册：写错了当场抛；随插件撤销；agent.ctx 上不能注册', async () => {
    const { host, registrations } = fakeHost({})
    const fiber = await consume(host, async ({ skills }) => {
      expect(() => skills.register({ ...skill, name: 'Bad Name' })).toThrow(/invalid skill name/)
      expect(() => skills.register({ ...skill, description: '' })).toThrow(/requires a description/)
      expect(() => skills.register({ ...skill, invocation: { modelInvocable: 'yes' } as never })).toThrow(TypeError)
      await skills.register(skill).ready
    })
    expect(registrations).toHaveLength(1)
    expect(registrations[0]).toMatchObject({ service: 'skills', method: 'register', args: [skill], plugin: 'consumer' })
    await fiber.dispose()
    expect(registrations[0]!.disposed).toBe(true)

    const scoped = fakeHost({})
    await consume(scoped.host, async ({ skills }) => {
      expect(() => skills.register(skill)).toThrow(/global/)
    }, () => 'agent-1')
    expect(scoped.registrations).toEqual([])
  })

  it('句柄可以提前撤销，宿主拒绝时 ready 报错', async () => {
    const refused = new ProtocolError('SKILL_DUPLICATE', 'taken')
    const rejected = Promise.reject(refused)
    rejected.catch(() => {})
    const { host, registrations } = fakeHost({ 'skills.register': rejected })
    host.register = (service, method, args, plugin, callback) => {
      const registration = { service, method, args, plugin, callback, disposed: false }
      registrations.push(registration)
      return Object.assign(() => { registration.disposed = true }, { ready: rejected as Promise<void> })
    }
    await consume(host, async ({ skills }) => {
      const handle = skills.register(skill)
      await expect(handle.ready).rejects.toBe(refused)
      handle()
    })
    expect(registrations[0]!.disposed).toBe(true)
  })
})

describe('ctx.commands', () => {
  const definition = { name: 'echo', description: 'Echo.', handler: () => ({ kind: 'success' as const }) }

  it('写错了当场抛，只把能过进程的部分交给宿主', async () => {
    const { host, registrations } = fakeHost({})
    await consume(host, async ({ commands }) => {
      expect(() => commands.register({ ...definition, name: 'Bad' })).toThrow(TypeError)
      expect(() => commands.register({ ...definition, description: ' ' })).toThrow(TypeError)
      expect(() => commands.register({ ...definition, handler: undefined as never })).toThrow(TypeError)
      expect(() => commands.register({ ...definition, input: { hint: '' } })).toThrow(TypeError)
      expect(() => commands.register({ ...definition, input: { hint: 'h', attachments: true } as never })).toThrow(/attachments/)
      // 显式写 false 等于没写
      commands.register({ ...definition, name: 'plain', input: { hint: 'h', attachments: false } as never })
      commands.register({ ...definition, definitionId: 'id', input: { hint: 'h' }, recordInput: false })
    })
    expect(registrations).toHaveLength(2)
    expect(registrations[1]!.args).toEqual([null, { name: 'echo', description: 'Echo.', definitionId: 'id', input: { hint: 'h' }, recordInput: false }])
  })

  it('在 agent.ctx 上注册时带上这个 agent', async () => {
    const { host, registrations } = fakeHost({})
    await consume(host, async ({ commands }) => { commands.register(definition) }, () => 'agent-1')
    expect(registrations[0]!.args[0]).toBe('agent-1')
  })

  it('处理函数收到调用，结果核对之后交给宿主', async () => {
    const handler = vi.fn()
    const { host, registrations } = fakeHost({})
    await consume(host, async ({ commands }) => { commands.register({ ...definition, handler }) })
    const invoke = (signal = new AbortController().signal) => registrations[0]!.callback!({ commandId: 'cmd-1', sessionId: 's', rawInput: ' x' }, signal)

    handler.mockResolvedValueOnce({ kind: 'success', text: 'ok', sourceEventSeq: 3, extra: 'dropped' })
    expect(await invoke()).toEqual({ kind: 'success', text: 'ok', sourceEventSeq: 3 })
    const invocation = handler.mock.calls[0]![0]
    expect(invocation).toMatchObject({ commandId: 'cmd-1', rawInput: ' x', attachments: [] })
    expect(invocation.agent).toBe(AGENT)
    expect(invocation.signal).toBeInstanceOf(AbortSignal)
    expect(Object.isFrozen(invocation)).toBe(true)

    handler.mockResolvedValueOnce({ kind: 'error', text: 'no' })
    expect(await invoke()).toEqual({ kind: 'error', text: 'no' })
    for (const wrong of [{ kind: 'error', text: ' ' }, { kind: 'nope' }, undefined, { kind: 'success', text: 1 }, { kind: 'success', sourceEventSeq: -1 }]) {
      handler.mockResolvedValueOnce(wrong)
      await expect(invoke()).rejects.toThrow(TypeError)
    }
  })

  it('读取与执行：没有时是 undefined，signal 接到调用上', async () => {
    const execution = { commandId: 'c', result: { kind: 'success' } }
    const { host, calls } = fakeHost({
      'commands.list': [{ name: 'echo', description: 'Echo.' }],
      'commands.find': null,
      'commands.execute': (sessionId: string, line: string) => line === '/echo' ? execution : null,
    })
    await consume(host, async ({ commands }) => {
      expect(await commands.list('s')).toHaveLength(1)
      expect(await commands.find('s', 'nope')).toBeUndefined()
      expect(await commands.execute('s', '/echo')).toEqual(execution)
      expect(await commands.execute('s', '/nope')).toBeUndefined()
      const controller = new AbortController()
      controller.abort(new Error('stopped'))
      await expect(commands.execute('s', '/echo', controller.signal)).rejects.toThrow('stopped')
    })
    expect(calls.filter((call) => call[0] === 'commands.execute')).toHaveLength(2)
  })
})
