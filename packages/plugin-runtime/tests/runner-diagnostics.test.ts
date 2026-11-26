/**
 * runner 的失败可见性：`inject` 的写法检查、依赖服务晚到后才激活的插件的失败上报、`ctx.logger` 进宿主日志。
 * 用假宿主驱动真的 runner 进程（要先 `pnpm build`，没有构建产物时跳过）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const RUNNER = fileURLToPath(new URL('../lib/runner.js', import.meta.url))

interface Message {
  id?: number
  method?: string
  params?: Record<string, any>
  result?: unknown
  error?: unknown
}

let child: ChildProcessWithoutNullStreams | undefined
afterEach(() => {
  child?.kill()
  child = undefined
})

class Host {
  readonly inbox: Message[] = []
  stderr = ''
  constructor() {
    child = spawn(process.execPath, [RUNNER], { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stderr.on('data', (data: Buffer) => { this.stderr += data })
    createInterface({ input: child.stdout }).on('line', (line) => { this.inbox.push(JSON.parse(line) as Message) })
  }

  send(message: Message): void { child!.stdin.write(`${JSON.stringify(message)}\n`) }

  async take(match: (message: Message) => boolean): Promise<Message> {
    const deadline = Date.now() + 3000
    for (;;) {
      const index = this.inbox.findIndex(match)
      if (index !== -1) return this.inbox.splice(index, 1)[0]!
      if (Date.now() > deadline) throw new Error(`timed out; inbox: ${JSON.stringify(this.inbox)}; stderr: ${this.stderr}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  /** 激活一个插件；返回激活的答复。 */
  async activate(source: string): Promise<Message> {
    const dir = mkdtempSync(join(tmpdir(), 'ftai-runner-diag-'))
    const entry = join(dir, 'plugin.mjs')
    writeFileSync(entry, source)
    this.send({ id: 1, method: 'activate', params: { plugins: [{ name: 'probe', entry }] } })
    return this.take((message) => message.id === 1 && 'result' in message)
  }
}

describe.skipIf(!existsSync(RUNNER))('runner diagnostics', () => {
  it('fails a plugin injecting typert, which is replaced by a class rather than a ctx service', async () => {
    const host = new Host()
    const reply = await host.activate(`export const name = 'p'; export const inject = ['typert']; export function apply() {}`)
    expect(reply.result).toMatchObject({ failed: [{ name: 'probe', code: 'service_unavailable', service: 'typert' }] })
  })

  it('counts a service as required whatever its inject option says', async () => {
    const host = new Host()
    const reply = await host.activate(`export const name = 'p'; export const inject = { workflowEngine: false }; export function apply() {}`)
    expect(reply.result).toMatchObject({ failed: [{ code: 'service_unavailable', service: 'workflowEngine' }] })
  })

  it('logs an exception thrown from a plugin callback and keeps the process running', async () => {
    const host = new Host()
    const reply = await host.activate(`export const name = 'p'; export function apply() { setTimeout(() => { throw new Error('boom-in-timer') }, 0) }`)
    expect(reply.result).toEqual({ failed: [] })
    const deadline = Date.now() + 3000
    while (!host.stderr.includes('boom-in-timer') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.stderr).toContain('[plugin-runtime] uncaught exception:')
    expect(host.stderr).toContain('boom-in-timer')
    // 进程还在，照常答复
    host.send({ id: 2, method: 'activate', params: { plugins: [] } })
    await host.take((message) => message.id === 2)
    expect(child!.exitCode).toBeNull()
  })

  it('reports an apply failure that happens after a late service arrives', async () => {
    const host = new Host()
    const reply = await host.activate(`export const name = 'p'; export const inject = ['tools']; export function apply() { throw new Error('boom-late') }`)
    expect(reply.result).toEqual({ failed: [] })
    host.send({ method: 'service.state', params: { service: 'tools', available: true } })
    const loaded = await host.take((message) => message.method === 'plugin.loaded')
    expect(loaded.params).toMatchObject({ name: 'probe', failure: { code: 'load_failed', message: expect.stringContaining('boom-late') } })
  })

  it('reports a registration the host rejects when the plugin applies after a late service arrives', async () => {
    const host = new Host()
    await host.activate(`
export const name = 'p'
export const inject = ['tools']
export function apply(ctx) { ctx.tools.register({ name: 'bash', description: 'd', parameters: {}, execute: async () => ({}) }) }
`)
    host.send({ method: 'service.state', params: { service: 'tools', available: true } })
    const call = await host.take((message) => message.method === 'service.call' && message.params?.service === 'tools' && message.params.method === 'register')
    host.send({ id: call.id!, error: { code: 'invalid_params', message: 'tool `bash` is already registered' } })
    const loaded = await host.take((message) => message.method === 'plugin.loaded')
    expect(loaded.params).toMatchObject({ name: 'probe', failure: { message: expect.stringContaining('already registered') } })
  })

  it('writes ctx.logger output to stderr', async () => {
    const host = new Host()
    await host.activate(`export const name = 'p'; export function apply(ctx) { ctx.logger('probe').error('LOGGER-ERROR-LINE') }`)
    for (let i = 0; i < 40 && !host.stderr.includes('LOGGER-ERROR-LINE'); i++) await new Promise((resolve) => setTimeout(resolve, 50))
    expect(host.stderr).toContain('LOGGER-ERROR-LINE')
  })
})
