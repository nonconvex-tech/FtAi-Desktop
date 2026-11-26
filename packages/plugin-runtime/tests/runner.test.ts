/**
 * runner 的插件协议：用一个假的宿主驱动真的 runner 进程（要先 `pnpm build`，没有构建产物时跳过）。
 * 核对宿主服务的可用性跟随 `service.state`：服务可用时插件激活并注册，撤销时注册随之撤销，再次可用时重新注册；
 * 注册带着调用方插件名，注册留下的回调（工具的执行）经 `callback` 回到插件；插件对 cordis 与插件接口的引用解析到
 * 运行时的那一份。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const RUNNER = fileURLToPath(new URL('../lib/runner.js', import.meta.url))

interface Message {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: unknown
}

/** 假宿主：收到的消息排队，按条件取；宿主自己的请求按 id 等应答。 */
class FakeHost {
  private readonly inbox: Message[] = []
  private readonly waiters: (() => void)[] = []
  private nextId = 1

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    createInterface({ input: child.stdout }).on('line', (line) => {
      this.inbox.push(JSON.parse(line) as Message)
      for (const wake of this.waiters.splice(0)) wake()
    })
  }

  send(message: Message): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params: params as Record<string, unknown> })
  }

  request(method: string, params: unknown): number {
    const id = this.nextId++
    this.send({ id, method, params: params as Record<string, unknown> })
    return id
  }

  /** 取第一条满足条件的消息（等它到达）。 */
  async take(match: (message: Message) => boolean): Promise<Message> {
    const deadline = Date.now() + 5000
    for (;;) {
      const index = this.inbox.findIndex(match)
      if (index !== -1) return this.inbox.splice(index, 1)[0]!
      if (Date.now() > deadline) throw new Error(`timed out; inbox: ${JSON.stringify(this.inbox)}`)
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve)
        setTimeout(resolve, 100)
      })
    }
  }

  /** 插件进程发来的服务调用；声明式注册照宿主的做法立即应答。 */
  async serviceCall(service: string, method: string): Promise<Message> {
    const call = await this.take((message) => message.method === 'service.call' && message.params?.service === service && message.params.method === method)
    this.send({ id: call.id!, result: null })
    return call
  }
}

let child: ChildProcessWithoutNullStreams | undefined

afterEach(() => {
  child?.kill()
  child = undefined
})

/** 在临时目录里写一个插件（目录里没有 node_modules），起 runner，报告 `tools` 可用并激活这个插件（`disabled` 时只交给它、不加载）。 */
function start(source: string, disabled = false): { host: FakeHost; dir: string; activate: number } {
  const dir = mkdtempSync(join(tmpdir(), 'ftai-runner-'))
  const entry = join(dir, 'plugin.mjs')
  writeFileSync(entry, source)
  child = spawn(process.execPath, [RUNNER], { stdio: ['pipe', 'pipe', 'pipe'] })
  const host = new FakeHost(child)
  host.notify('service.state', { service: 'tools', available: true })
  const activate = host.request('activate', { plugins: [{ name: 'probe', entry, disabled }] })
  return { host, dir, activate }
}

describe.skipIf(!existsSync(RUNNER))('runner', () => {
  it('fails a plugin that needs a service the SDK does not provide, naming the service and its replacement', async () => {
    const { host, activate } = start(`
export const name = 'needs-workflow'
export const inject = ['tools', 'workflowEngine']
export function apply() {}
`)
    const reply = await host.take((message) => message.id === activate && 'result' in message)
    expect(reply.result).toMatchObject({ failed: [{ name: 'probe', code: 'service_unavailable', service: 'workflowEngine' }] })
    expect((reply.result as { failed: { replacement: string }[] }).failed[0]!.replacement).toContain('脚本运行时')
  })

  it('validates a declared Config against an empty config when the plugin has no settings document', async () => {
    const { host, activate } = start(`
export const name = 'with-config'
export const Config = { '~standard': { version: 1, vendor: 'test', validate: (value) => value === undefined ? { issues: [{ message: 'expected object' }] } : { value: { x: 1, ...value } } } }
export function apply(ctx, config) { if (config.x !== 1) throw new Error('defaults were not applied') }
`)
    const reply = await host.take((message) => message.id === activate && 'result' in message)
    expect(reply.result).toEqual({ failed: [] })
  })

  it('fails a plugin when the host rejects a registration it made while activating', async () => {
    const { host, activate } = start(`
import { defineTool } from '@ftai/plugin-sdk/host'
export const name = 'duplicate-tool'
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register(defineTool({ name: 'bash', description: 'd', parameters: {}, output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [] }, execute: async () => ({}) }))
}
`)
    const call = await host.take((message) => message.method === 'service.call' && message.params?.service === 'tools' && message.params.method === 'register')
    host.send({ id: call.id!, error: { code: 'invalid_params', message: 'tool `bash` is already registered' } })
    const reply = await host.take((message) => message.id === activate && 'result' in message)
    expect(reply.result).toMatchObject({ failed: [{ name: 'probe', code: 'load_failed', message: expect.stringContaining('tool `bash` is already registered') }] })
    // 卸下时撤销这个插件的其余注册
    await host.take((message) => message.method === 'unregister')
  })

  it('keeps stdin and stdout for the protocol when a plugin uses them', async () => {
    // FakeHost 逐行按 JSON 解析 stdout：写到协议里的行会让它抛错；插件读到协议的输入时抛错，进程就没了
    const { host, activate } = start(`
export const name = 'stdio'
export function apply() {
  process.stdout.write('not protocol\\n')
  process.stdin.on('data', () => { throw new Error('read the protocol') })
}
`)
    expect((await host.take((message) => message.id === activate && 'result' in message)).result).toEqual({ failed: [] })
    const disabled = host.request('plugins.disable', { name: 'probe' })
    expect((await host.take((message) => message.id === disabled && 'result' in message)).result).toBeNull()
  })

  it('provides ctx.sessions: a plugin that injects it activates', async () => {
    const { host, activate } = start(`
export const name = 'flushing'
export const inject = ['sessions']
export async function apply(ctx) {
  if (await ctx.sessions.flush({ id: 'any' }) !== true) throw new Error('flush did not resolve to true')
}
`)
    const flush = await host.take((message) => message.method === 'service.call' && message.params?.service === 'sessions' && message.params.method === 'flush')
    expect(flush.params?.args).toEqual(['any'])
    host.send({ id: flush.id!, result: true })
    expect((await host.take((message) => message.id === activate && 'result' in message)).result).toEqual({ failed: [] })
  })

  it('cancels plain host calls through their signal', async () => {
    const { host, activate } = start(`
export const name = 'aborting'
export const inject = ['agentDefaultModel']
export function apply(ctx) {
  const controller = new AbortController()
  ctx.agentDefaultModel.currentSelection(controller.signal).catch((error) => { console.error(error) })
  setTimeout(() => { controller.abort() }, 0)
}
`)
    host.notify('service.state', { service: 'agentDefaultModel', available: true })
    const call = await host.take((message) => message.method === 'service.call' && message.params?.service === 'agentDefaultModel')
    expect(call.params).toMatchObject({ method: 'currentSelection', args: [] })
    const aborted = await host.take((message) => message.method === 'service.abort')
    expect(aborted.params).toEqual({ abort: call.params!.abort })
    await host.take((message) => message.id === activate && 'result' in message)
  })

  it('gives agent.ctx listeners only their agent, passes other agents down waterfalls and reports the initiator', async () => {
    const { host, activate } = start(`
export const name = 'scoped'
export const inject = ['tools', 'agents']
export function apply(ctx) {
  ctx.tools.register({
    name: 'scoped_probe', description: 'probe', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => ctx.agents.requireInitiator().id,
  })
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.on('agent/pre-step', async (payload, next) => {
      const decided = await next()
      return { ...decided, marked: payload.agent.id + ':' + ctx.agents.currentInitiator().id }
    })
    if (agent.id === 'a') {
      try { agent.ctx.on('ftai-packs/changed', () => {}) } catch (error) { ctx.tools.register({ name: 'scoped_refused', description: error.message, parameters: {}, output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '' }) }
    }
  })
}
`)
    const tool = await host.serviceCall('tools', 'register')
    const created = await host.take((message) => message.method === 'listen' && message.params?.point === 'agent/created')
    await host.take((message) => message.id === activate && 'result' in message)

    for (const id of ['a', 'b']) {
      const call = host.request('invoke', { listener: created.params!.listener, point: 'agent/created', input: { agent: { id }, source: 'startup' }, call: 100 })
      await host.take((message) => message.id === call && 'result' in message)
    }
    const refused = await host.serviceCall('tools', 'register')
    expect(refused.params).toMatchObject({ args: [{ schema: { name: 'scoped_refused' } }] })
    expect(JSON.stringify(refused.params)).toContain('has no agent')

    const preStep = (await host.take((message) => message.method === 'listen' && message.params?.point === 'agent/pre-step')).params!.listener
    await host.take((message) => message.method === 'listen' && message.params?.point === 'agent/pre-step')
    const input = (id: string) => ({ agent: { id }, turn: 1, step: 1, messages: [] })
    // 这个 agent 的：监听者收到，发起者是它
    const own = host.request('invoke', { listener: preStep, point: 'agent/pre-step', input: input('a'), chain: 1, call: 101 })
    let next = await host.take((message) => message.method === 'next' && message.params?.chain === 1)
    host.send({ id: next.id!, result: { kind: 'enter', messages: [] } })
    expect((await host.take((message) => message.id === own && 'result' in message)).result).toMatchObject({ marked: 'a:a' })
    // 别的 agent 的：直接转给下一个，结论原样
    const other = host.request('invoke', { listener: preStep, point: 'agent/pre-step', input: input('b'), chain: 2, call: 102 })
    next = await host.take((message) => message.method === 'next' && message.params?.chain === 2)
    host.send({ id: next.id!, result: { kind: 'reject' } })
    expect((await host.take((message) => message.id === other && 'result' in message)).result).toEqual({ kind: 'reject' })

    // 工具执行时发起者是这次调用所在的 agent
    const exec = { token: 't', callId: 'c', name: 'scoped_probe', arguments: '{}', agent: { id: 'a' } }
    const run = host.request('callback', { registration: tool.params!.registration, call: 103, input: { op: 'execute', exec, cwd: '/tmp' } })
    expect((await host.take((message) => message.id === run && 'result' in message)).result).toEqual({ content: [{ type: 'text', text: 'a' }], isError: false })
  })

  it('keeps the tools when a system-prompt/assemble listener answers without them', async () => {
    const { host, activate } = start(`
export const name = 'presenting'
export function apply(ctx) {
  // 照 dsh 0.2.2-rc.1 写：载荷没有 tools，新建一个只带段的对象
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    if (assembly.variables.mode === 'own') return { sections: [], contexts: assembly.contexts, variables: assembly.variables }
    const decided = await next()
    return { sections: decided.sections, contexts: decided.contexts, variables: decided.variables }
  })
}
`)
    const listener = (await host.take((message) => message.method === 'listen' && message.params?.point === 'system-prompt/assemble')).params!.listener
    await host.take((message) => message.id === activate && 'result' in message)
    const tool = (name: string) => ({ name, description: '', parameters: {} })
    const input = (mode: string) => ({ assembly: { sections: [{ name: 's', order: 0, text: 'x' }], contexts: [], tools: [tool('read')], variables: { mode } } })
    // 调了 next：补上下游给的工具
    const viaNext = host.request('invoke', { listener, point: 'system-prompt/assemble', input: input('next'), chain: 7, call: 200 })
    const next = await host.take((message) => message.method === 'next' && message.params?.chain === 7)
    host.send({ id: next.id!, result: { sections: [], contexts: [], tools: [tool('read'), tool('grep')], variables: { mode: 'next' } } })
    expect((await host.take((message) => message.id === viaNext && 'result' in message)).result).toMatchObject({ tools: [tool('read'), tool('grep')] })
    // 没调 next：补上收到的工具
    const own = host.request('invoke', { listener, point: 'system-prompt/assemble', input: input('own'), chain: 8, call: 201 })
    expect((await host.take((message) => message.id === own && 'result' in message)).result).toEqual({ sections: [], contexts: [], tools: [tool('read')], variables: { mode: 'own' } })
  })

  it('passes the call on when a listener was just removed', async () => {
    const { host, activate } = start(`
export const name = 'gone'
export const inject = ['tools']
export function apply() {}
`)
    await host.take((message) => message.id === activate && 'result' in message)
    // 撤销的通知还在路上时宿主发来的调用：瀑布转给下一个，等待类算通过，都不算失败
    const waterfall = host.request('invoke', { listener: 9999, point: 'agent/pre-step', input: { agent: { id: 'a' }, turn: 1, step: 1, messages: [] }, chain: 5, call: 1 })
    const next = await host.take((message) => message.method === 'next' && message.params?.chain === 5)
    host.send({ id: next.id!, result: { kind: 'reject' } })
    expect((await host.take((message) => message.id === waterfall && 'result' in message)).result).toEqual({ kind: 'reject' })
    const wait = host.request('invoke', { listener: 9999, point: 'agent/turn-stopping', input: { agent: { id: 'a' }, turn: 1 }, call: 2 })
    expect((await host.take((message) => message.id === wait && 'result' in message)).result).toBeNull()
  })

  it('fills in the working directory when a handle first seen without one gets it later', async () => {
    const { host, activate } = start(`
export const name = 'cwd'
export const inject = ['tools']
export function apply(ctx) {
  ctx.on('session/event', () => {})
  ctx.on('agent/created', ({ agent }) => {
    ctx.tools.register({ name: 'cwd_probe', description: String(agent.session.header.cwd), parameters: {}, output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '' })
  })
}
`)
    const event = await host.take((message) => message.method === 'listen' && message.params?.point === 'session/event')
    const created = await host.take((message) => message.method === 'listen' && message.params?.point === 'agent/created')
    await host.take((message) => message.id === activate && 'result' in message)
    host.notify('emit', { listener: event.params!.listener, point: 'session/event', input: { sessionId: 'a', event: { type: 'x', seq: 0, time: 0, data: {} } } })
    const call = host.request('invoke', { listener: created.params!.listener, point: 'agent/created', input: { agent: { id: 'a', cwd: '/work' }, source: 'resume' }, call: 1 })
    await host.take((message) => message.id === call && 'result' in message)
    const register = await host.serviceCall('tools', 'register')
    expect(register.params).toMatchObject({ args: [{ schema: { name: 'cwd_probe', description: '/work' } }] })
  })

  it('aborts the signal of a listener the host stopped waiting for', async () => {
    const { host, activate } = start(`
export const name = 'waiting'
export const inject = ['tools']
export function apply(ctx) {
  ctx.on('agent/turn-stopping', ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { reject(new Error('stopped waiting')) })
  }))
}
`)
    const listen = await host.take((message) => message.method === 'listen' && message.params?.point === 'agent/turn-stopping')
    await host.take((message) => message.id === activate && 'result' in message)
    const call = host.request('invoke', { listener: listen.params!.listener, point: 'agent/turn-stopping', input: { agent: { id: 'a' }, turn: 1 }, call: 7 })
    host.notify('callback.cancel', { call: 7 })
    expect((await host.take((message) => message.id === call && 'error' in message)).error).toMatchObject({ message: expect.stringContaining('stopped waiting') })
  })

  it('keeps disabled plugins unloaded until they are enabled', async () => {
    const { host, activate } = start(`
export const name = 'later'
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register({ name: 'later_probe', description: 'probe', parameters: {}, execute: async () => 'ok' })
}
`, true)
    const reply = await host.take((message) => message.id === activate && 'result' in message)
    expect(reply.result).toEqual({ failed: [] })
    const enable = host.request('plugins.enable', { name: 'probe' })
    const register = await host.serviceCall('tools', 'register')
    expect(register.params).toMatchObject({ plugin: 'probe', args: [{ schema: { name: 'later_probe' } }] })
    expect(await host.take((message) => message.id === enable && 'result' in message)).toMatchObject({ result: null })
  })

  it('resolves cordis and the plugin interface to the runtime copies', async () => {
    const { host, activate } = start(`
import { Context } from 'cordis'
import { defineTool } from '@ftai/plugin-sdk/host'
import { pluginRecordOf } from '@ftai/plugin-host-api'
export const name = 'shared'
export const inject = ['tools']
export function apply(ctx) {
  // 第二份 cordis 的 Context 不是同一个类
  if (!(ctx instanceof Context)) throw new Error('plugin got a second copy of cordis')
  ctx.tools.register(defineTool({ name: 'shared_probe', description: typeof pluginRecordOf, parameters: {}, output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute: async () => 'ok' }))
}
`)
    const register = await host.serviceCall('tools', 'register')
    expect(register.params).toMatchObject({ args: [{ schema: { name: 'shared_probe', description: 'function' } }] })
    const reply = await host.take((message) => message.id === activate && 'result' in message)
    expect(reply.result).toEqual({ failed: [] })
  })

  it('supplies schemastery when the plugin did not install it, and validates Config with it', async () => {
    const { host, activate } = start(`
import Schema from '@deepseek-ai/schemastery'
export const name = 'schemastery-config'
export const Config = Schema.object({ greeting: Schema.string().default('hi'), retries: Schema.natural().default(2) })
export function apply(ctx, config) { if (config.greeting !== 'hi' || config.retries !== 2) throw new Error('defaults were not applied: ' + JSON.stringify(config)) }
`)
    const reply = await host.take((message) => message.id === activate && 'result' in message)
    expect(reply.result).toEqual({ failed: [] })
  })

  it('keeps the schemastery a plugin installed itself', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ftai-runner-'))
    const own = join(dir, 'node_modules', '@deepseek-ai', 'schemastery')
    mkdirSync(own, { recursive: true })
    writeFileSync(join(own, 'package.json'), JSON.stringify({ name: '@deepseek-ai/schemastery', type: 'module', exports: './index.js' }))
    writeFileSync(join(own, 'index.js'), "export default 'own copy'\n")
    const entry = join(dir, 'plugin.mjs')
    writeFileSync(entry, `
import Schema from '@deepseek-ai/schemastery'
export const name = 'own-schemastery'
export function apply() { if (Schema !== 'own copy') throw new Error('the runtime copy replaced the plugin copy') }
`)
    child = spawn(process.execPath, [RUNNER], { stdio: ['pipe', 'pipe', 'pipe'] })
    const host = new FakeHost(child)
    const activate = host.request('activate', { plugins: [{ name: 'probe', entry }] })
    const reply = await host.take((message) => message.id === activate && 'result' in message)
    expect(reply.result).toEqual({ failed: [] })
  })

  it('follows host service availability and routes tool callbacks', async () => {
    const { host, dir, activate } = start(`
export const name = 'probe-plugin'
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register({
    name: 'probe_echo',
    description: 'Echo.',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async ({ text }) => 'echo:' + text,
  })
}
`)
    const register = await host.serviceCall('tools', 'register')
    expect(register.params).toMatchObject({
      args: [{ schema: { name: 'probe_echo', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }, needsApproval: false }],
      plugin: 'probe',
    })
    await host.take((message) => message.id === activate && 'result' in message)

    // 工具的执行经注册留下的回调回到插件
    const exec = { token: 't1', callId: 'c1', name: 'probe_echo', arguments: '{"text":"hi"}', agent: { id: 's1' } }
    const call = host.request('callback', { registration: register.params!.registration, call: 1, input: { op: 'execute', exec, cwd: dir } })
    const reply = await host.take((message) => message.id === call && 'result' in message)
    expect(reply.result).toEqual({ content: [{ type: 'text', text: 'echo:hi' }], isError: false })

    // 服务撤销：插件停用，注册随之撤销；再次可用时插件重新激活、重新注册
    host.notify('service.state', { service: 'tools', available: false })
    const unregister = await host.take((message) => message.method === 'unregister')
    expect(unregister.params).toEqual({ id: register.params!.registration })
    host.notify('service.state', { service: 'tools', available: true })
    const again = await host.serviceCall('tools', 'register')
    expect(again.params?.registration).not.toBe(register.params!.registration)
  })

  it('hands out text and image blocks with only their wire fields', async () => {
    const { host, dir, activate } = start(`
export const name = 'probe-plugin'
export const inject = ['tools']
const attachment = { attachmentId: 'sha256:ab', mediaType: 'image/png', bytes: 2, width: 1, height: 1 }
export function apply(ctx) {
  ctx.tools.register({
    name: 'probe_page', description: 'Page.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value, extra: 1 }, { type: 'image', attachment, offloaded: false }] },
    execute: async () => 'page 1',
  })
  ctx.tools.register({
    name: 'probe_reasoning', description: 'Reasoning.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'reasoning', text: value }] },
    execute: async () => 'thought',
  })
}
`)
    const page = await host.serviceCall('tools', 'register')
    const reasoning = await host.serviceCall('tools', 'register')
    await host.take((message) => message.id === activate && 'result' in message)

    const run = async (registration: unknown, name: string) => {
      const exec = { token: name, callId: name, name, arguments: '{}', agent: { id: 's1' } }
      const call = host.request('callback', { registration, call: 1, input: { op: 'execute', exec, cwd: dir } })
      return (await host.take((message) => message.id === call && 'result' in message)).result
    }
    expect(await run(page.params!.registration, 'probe_page')).toEqual({
      content: [{ type: 'text', text: 'page 1' }, { type: 'image', attachment: { attachmentId: 'sha256:ab', mediaType: 'image/png', bytes: 2, width: 1, height: 1 } }],
      isError: false,
    })
    // 线上只有文本与图片块：别的块作为这次调用的失败交给模型
    expect(await run(reasoning.params!.registration, 'probe_reasoning')).toEqual({
      content: [{ type: 'text', text: 'tool output can only contain text and image blocks, got "reasoning"' }],
      isError: true,
    })
  })

  it('declares sandbox escalation for the host to add and approve the two parameters', async () => {
    const { host, activate } = start(`
export const name = 'probe-plugin'
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register({
    name: 'probe_save', description: 'Save.', parameters: {}, sandboxEscalation: true,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'saved',
  })
}
`)
    const register = await host.serviceCall('tools', 'register')
    expect(register.params?.args).toEqual([{ schema: { name: 'probe_save', description: 'Save.', parameters: { type: 'object', properties: {} } }, needsApproval: false, sandboxEscalation: true }])
    await host.take((message) => message.id === activate && 'result' in message)
  })

  it('tells the host which tools are concurrency safe', async () => {
    const { host, activate } = start(`
export const name = 'probe-plugin'
export const inject = ['tools']
const output = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }
export function apply(ctx) {
  ctx.tools.register({ name: 'probe_peek', description: 'Peek.', parameters: {}, isConcurrencySafe: true, output, execute: async () => 'seen' })
  ctx.tools.register({ name: 'probe_poke', description: 'Poke.', parameters: {}, isConcurrencySafe: false, output, execute: async () => 'done' })
}
`)
    const peek = await host.serviceCall('tools', 'register')
    const poke = await host.serviceCall('tools', 'register')
    expect(peek.params?.args).toEqual([{ schema: { name: 'probe_peek', description: 'Peek.', parameters: { type: 'object', properties: {} } }, needsApproval: false, concurrencySafe: true }])
    expect(poke.params?.args).toEqual([{ schema: { name: 'probe_poke', description: 'Poke.', parameters: { type: 'object', properties: {} } }, needsApproval: false }])
    await host.take((message) => message.id === activate && 'result' in message)
  })

  it('gives tools the session\'s current working directory, following changes and kept apart per session', async () => {
    const { host, activate } = start(`
export const name = 'probe-plugin'
export const inject = ['tools']
const handles = new Map()
export function apply(ctx) {
  ctx.tools.register({
    name: 'probe_cwd', description: 'Cwd.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async (_args, exec) => {
      // 句柄不因目录变化换成别的对象
      const session = exec.agent.session
      if ((handles.get(session.id) ?? session) !== session) throw new Error('session handle changed')
      handles.set(session.id, session)
      return session.header.cwd ?? '(none)'
    },
  })
}
`)
    const register = await host.serviceCall('tools', 'register')
    await host.take((message) => message.id === activate && 'result' in message)

    let calls = 0
    const run = async (agent: { id: string; cwd?: string }, cwd: string) => {
      calls += 1
      const exec = { token: `t${calls}`, callId: `c${calls}`, name: 'probe_cwd', arguments: '{}', agent }
      const call = host.request('callback', { registration: register.params!.registration, call: calls, input: { op: 'execute', exec, cwd } })
      return ((await host.take((message) => message.id === call && 'result' in message)).result as { content: { text: string }[] }).content[0]!.text
    }
    // 会话头没记目录（之后才设的）：用这次调用带的当前目录，不落到宿主的默认目录
    expect(await run({ id: 's1' }, '/work/a')).toBe('/work/a')
    // 换了目录，新调用跟着换
    expect(await run({ id: 's1' }, '/work/b')).toBe('/work/b')
    // 会话头记的是建会话时的目录，换过之后以当前目录为准；两个会话互不串
    expect(await run({ id: 's2', cwd: '/project/s2' }, '/work/s2')).toBe('/work/s2')
    expect(await run({ id: 's1' }, '/work/b')).toBe('/work/b')
    expect(await run({ id: 's2', cwd: '/project/s2' }, '/work/s2')).toBe('/work/s2')
  })
})
