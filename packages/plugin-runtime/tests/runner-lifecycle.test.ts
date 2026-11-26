/**
 * 真的 runner 进程，假的宿主（要先 `pnpm build`，没有构建产物时跳过）：配置文档到插件的路径、改配置后的重新加载、`domain/changed` 只发给拥有者、
 * `ctx.invocation` 与 `exit`。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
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
  error?: { code: string; message: string }
}

class FakeHost {
  private readonly inbox: Message[] = []
  private readonly waiters: (() => void)[] = []
  private nextId = 1000

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    createInterface({ input: child.stdout }).on('line', (line) => {
      this.inbox.push(JSON.parse(line) as Message)
      for (const wake of this.waiters.splice(0)) wake()
    })
  }

  send(message: Message): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  request(method: string, params: unknown): number {
    const id = this.nextId++
    this.send({ id, method, params: params as Record<string, unknown> })
    return id
  }

  async take(match: (message: Message) => boolean, timeoutMs = 8000): Promise<Message> {
    const deadline = Date.now() + timeoutMs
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

  reply(id: number): Promise<Message> {
    return this.take((message) => message.id === id && message.method === undefined)
  }
}

const children: ChildProcessWithoutNullStreams[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
})

interface Row {
  name: string
  source: string
  config?: unknown
  /** `ftai.plugins`：同一个包里再加载的模块。 */
  rows?: { source: string; config?: unknown }[]
}

/** 起 runner，激活几个内联的插件；`__DIR__` 换成测试目录。插件往 `<目录>/log` 记事，测试读它。 */
async function start(rows: Row[], before?: (dir: string, dataDir: (name: string) => string) => void, env?: NodeJS.ProcessEnv) {
  const dir = mkdtempSync(join(tmpdir(), 'ftai-runner-'))
  const dataDir = (name: string): string => join(dir, 'data', name)
  before?.(dir, dataDir)
  const write = (file: string, source: string): string => {
    const entry = join(dir, file)
    writeFileSync(entry, source.replaceAll('__DIR__', dir.replaceAll('\\', '/')))
    return entry
  }
  const plugins = rows.map(({ name, source, config, rows: extra }) => ({
    name,
    entry: write(`${name}.mjs`, source),
    dataDir: dataDir(name),
    ...config === undefined ? {} : { config },
    ...extra === undefined ? {} : { rows: extra.map((row, index) => ({ entry: write(`${name}-${String(index)}.mjs`, row.source), ...row.config === undefined ? {} : { config: row.config } })) },
  }))
  const child = spawn(process.execPath, [RUNNER], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } })
  children.push(child)
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  const host = new FakeHost(child)
  const activated = await host.reply(host.request('activate', { plugins }))
  return {
    host,
    child,
    dir,
    dataDir,
    failed: (activated.result as { failed: { name: string; code: string; message: string }[] }).failed,
    stderr: () => stderr,
    log: (): unknown[] => existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as unknown) : [],
  }
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 8000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((wake) => setTimeout(wake, 20))
  }
}

/** 插件源码的开头：记事的函数。 */
const PRELUDE = `
import { appendFileSync } from 'node:fs'
const log = (entry) => appendFileSync('__DIR__/log', JSON.stringify(entry) + '\\n')
`

/** 手写的 standard schema：临时目录里没有 zod。`x` 默认 1，必须是数字；`secret` 是密钥。 */
const CONFIG = `
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate(value) {
      if (typeof value !== 'object' || value === null) return { issues: [{ message: 'expected object' }] }
      if (value.x !== undefined && typeof value.x !== 'number') return { issues: [{ message: 'expected number', path: ['x'] }] }
      return { value: { x: 1, ...value } }
    },
    jsonSchema: { input: () => ({ type: 'object', properties: { x: { type: 'number', default: 1 }, secret: { type: 'string', writeOnly: true } } }) },
  },
}
`

describe.skipIf(!existsSync(RUNNER))('plugin configuration', () => {
  it('gives the document to the plugin, validated against its Config; no document is still {}', async () => {
    const { failed, log } = await start([
      { name: 'with-doc', source: `${PRELUDE}${CONFIG}export const name = 'with-doc'; export function apply(ctx, config) { log({ with: config }) }` },
      { name: 'no-doc', source: `${PRELUDE}${CONFIG}export const name = 'no-doc'; export function apply(ctx, config) { log({ without: config }) }` },
    ], (_dir, dataDir) => {
      mkdirSync(dataDir('with-doc'), { recursive: true })
      writeFileSync(join(dataDir('with-doc'), 'settings.json'), JSON.stringify({ x: 5, extra: 'y' }))
    })
    expect(failed).toEqual([])
    expect(log()).toEqual([{ with: { x: 5, extra: 'y' } }, { without: { x: 1 } }])
  })

  it('layers the document over what the host gave', async () => {
    const { log } = await start([
      { name: 'layered', config: { x: 2, fromHost: true, nested: { a: 1, b: 2 } }, source: `${PRELUDE}${CONFIG}export const name = 'layered'; export function apply(ctx, config) { log(config) }` },
    ], (_dir, dataDir) => {
      mkdirSync(dataDir('layered'), { recursive: true })
      writeFileSync(join(dataDir('layered'), 'settings.json'), JSON.stringify({ x: 3, nested: { b: 9 } }))
    })
    expect(log()).toEqual([{ x: 3, fromHost: true, nested: { a: 1, b: 9 } }])
  })

  it.each([
    ['not JSON', '{ nope', 'is not valid JSON'],
    ['not an object', '[1]', 'is not a JSON object'],
    ['against the Config', '{"x":"text"}', 'does not match the plugin\'s Config'],
  ])('fails loading and names the file when the document is %s', async (_label, content, message) => {
    const { failed, dataDir, log } = await start([
      { name: 'broken', source: `${PRELUDE}${CONFIG}export const name = 'broken'; export function apply() { log('applied') }` },
      { name: 'fine', source: `${PRELUDE}export const name = 'fine'; export function apply() { log('fine') }` },
    ], (_dir, data) => {
      mkdirSync(data('broken'), { recursive: true })
      writeFileSync(join(data('broken'), 'settings.json'), content)
    })
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ name: 'broken', code: 'load_failed' })
    expect(failed[0]!.message).toContain(join(dataDir('broken'), 'settings.json'))
    expect(failed[0]!.message).toContain(message)
    expect(log()).toEqual(['fine'])
  })

  it('reloads the plugin with the new config after a write, by default', async () => {
    const { log, host } = await start([{
      name: 'reloading',
      source: `${PRELUDE}${CONFIG}
export const name = 'reloading'
export const inject = ['settings']
let generation = 0
export function apply(ctx, config) {
  const mine = ++generation
  log({ generation: mine, x: config.x })
  ctx.effect(() => () => log({ revoked: mine }))
  ctx.on('settings/document-updated', (ns, revision) => log({ updated: ns, revision, in: mine }))
  if (mine === 1) setTimeout(async () => {
    const [{ revision }] = ctx.settings.describe()
    await ctx.settings.update('reloading', { x: 7 }, revision)
    log({ wrote: true })
  }, 10)
}`,
    }])
    await until(() => log().some((entry) => (entry as { generation?: number }).generation === 2), 'the reload')
    expect(log()).toEqual([
      { generation: 1, x: 1 },
      { updated: 'reloading', revision: 1, in: 1 },
      { wrote: true },
      { revoked: 1 },
      { generation: 2, x: 7 },
    ])
    await host.take((message) => message.method === 'plugin.loaded' && message.params?.['name'] === 'reloading' && message.params['failure'] === undefined)
  })

  it('does not reload with auto:false: the plugin hears the event and reads describe()', async () => {
    const { log } = await start([{
      name: 'manual',
      source: `${PRELUDE}${CONFIG}
export const name = 'manual'
export const inject = ['settings']
let generation = 0
export function apply(ctx, config) {
  const mine = ++generation
  log({ generation: mine })
  ctx.effect(() => ctx.settings.configure({ auto: false }, ctx.fiber))
  ctx.on('settings/document-updated', (ns, revision) => {
    const [view] = ctx.settings.describe()
    log({ ns, revision, x: view.value.x, config: config.x, auto: view.autoGenerate })
  })
  setTimeout(() => void ctx.settings.update('manual', { x: 8 }), 10)
}`,
    }])
    await until(() => log().length >= 2, 'the event')
    await new Promise((wake) => setTimeout(wake, 200))
    expect(log()).toEqual([{ generation: 1 }, { ns: 'manual', revision: 1, x: 8, config: 1, auto: false }])
  })

  it('does not reload or bump the revision when a write changes nothing', async () => {
    const { log } = await start([{
      name: 'idempotent',
      source: `${PRELUDE}${CONFIG}
export const name = 'idempotent'
export const inject = ['settings']
export async function apply(ctx) {
  log('applied')
  // 每次激活都写同样的内容：不能变成一直重新加载
  await ctx.settings.update('idempotent', { x: 4 })
  log({ revision: ctx.settings.describe()[0].revision })
}`,
    }])
    await until(() => log().filter((entry) => entry === 'applied').length >= 2, 'the one reload')
    await new Promise((wake) => setTimeout(wake, 200))
    expect(log().filter((entry) => entry === 'applied')).toHaveLength(2)
  })

  it('reports a reload that fails to the host, and keeps writes to other namespaces out', async () => {
    const { host, log } = await start([
      {
        name: 'fails-later',
        source: `${PRELUDE}${CONFIG}
export const name = 'fails-later'
export const inject = ['settings']
let generation = 0
export function apply(ctx) {
  if (++generation === 2) throw new Error('second activation refused')
  setTimeout(() => void ctx.settings.update('fails-later', { x: 2 }), 10)
}`,
      },
      {
        name: 'nosy',
        source: `${PRELUDE}${CONFIG}
export const name = 'nosy'
export const inject = ['settings']
export async function apply(ctx) {
  const results = []
  for (const write of [
    () => ctx.settings.update('fails-later', { x: 99 }),
    () => ctx.settings.replace('agent', {}),
    () => ctx.settings.mutate('terminal-controller', []),
  ]) await write().then(() => results.push('wrote'), (error) => results.push(error.message))
  log({ results, views: ctx.settings.describe().map((view) => view.ns) })
}`,
      },
    ])
    const loaded = await host.take((message) => message.method === 'plugin.loaded')
    expect(loaded.params).toMatchObject({ name: 'fails-later', failure: { code: 'load_failed', message: 'second activation refused' } })
    const [entry] = log() as { results: string[]; views: string[] }[]
    expect(entry!.results).toHaveLength(3)
    for (const result of entry!.results) expect(result).toContain('a plugin only configures itself')
    expect(entry!.views).toEqual(['nosy'])
  })

  it('keeps the settings API shape of 0.12: conflicts, replace, mutate, redaction, the document path', async () => {
    const { log, failed, dataDir } = await start([{
      name: 'shapes',
      source: `${PRELUDE}${CONFIG}
export const name = 'shapes'
export const inject = ['settings']
const guard = async (run) => { try { await run(); return 'ok' } catch (error) { return { name: error.name, code: error.code, expected: error.expected, actual: error.actual, message: error.message } } }
export async function apply(ctx) {
  ctx.settings.configure({ auto: false })
  const s = ctx.settings
  log({ writable: s.writable, path: s.documentPath })
  log({ before: s.describe()[0] })
  log({ conflict: await guard(() => s.update('shapes', { x: 2 }, 5)) })
  log({ invalid: await guard(() => s.update('shapes', { x: 'no' })) })
  log({ date: await guard(() => s.update('shapes', { when: new Date(0) })) })
  log({ update: await guard(() => s.update('shapes', { x: 2, secret: 'shh', list: [1, 2, 3] }, 0)) })
  log({ redacted: s.describe({ redactSecrets: true })[0] })
  log({ plain: s.describe()[0].user })
  await s.mutate('shapes', [{ op: 'unset', path: ['list', '0'] }, { op: 'set', path: ['deep', 'a'], value: true }])
  log({ mutated: s.describe()[0].user })
  await s.replace('shapes', { x: 3 })
  log({ replaced: s.describe()[0].user, revision: s.describe()[0].revision })
  log({ duplicate: await guard(() => s.configure({ auto: false })) })
}`,
    }])
    expect(failed).toEqual([])
    const entries = log() as Record<string, any>[]
    expect(entries[0]).toEqual({ writable: true, path: join(dataDir('shapes'), 'settings.json') })
    expect(entries[1]!['before']).toEqual({
      ns: 'shapes',
      autoGenerate: false,
      revision: 0,
      applies: 'live',
      schema: { type: 'object', properties: { x: { type: 'number', default: 1 }, secret: { type: 'string', writeOnly: true } } },
      value: { x: 1 },
      base: { x: 1 },
    })
    expect(entries[2]!['conflict']).toMatchObject({ name: 'SettingsConflictError', code: 'SETTINGS_CONFLICT', expected: 5, actual: 0 })
    expect(entries[3]!['invalid'].message).toContain('expected number')
    expect(entries[4]!['date'].message).toContain('$.when')
    expect(entries[5]!['update']).toBe('ok')
    expect(entries[6]!['redacted']).toMatchObject({ value: { x: 2, list: [1, 2, 3] }, user: { x: 2, list: [1, 2, 3] }, secrets: [{ path: ['secret'], set: true }], revision: 1 })
    expect(entries[6]!['redacted'].value.secret).toBeUndefined()
    expect(entries[6]!['redacted'].user.secret).toBeUndefined()
    expect(entries[7]!['plain'].secret).toBe('shh')
    expect(entries[8]!['mutated']).toEqual({ x: 2, secret: 'shh', list: [2, 3], deep: { a: true } })
    expect(entries[9]).toEqual({ replaced: { x: 3 }, revision: 3 })
    expect(entries[10]!['duplicate'].message).toContain('already configured')
  })

  it('notices a hand-edited document at describe(), and prepareDocument creates an empty one without counting as a change', async () => {
    const { log, dataDir } = await start([{
      name: 'edited',
      source: `${PRELUDE}${CONFIG}
export const name = 'edited'
export const inject = ['settings']
export async function apply(ctx) {
  ctx.settings.configure({ auto: false })
  ctx.on('settings/document-updated', (ns, revision) => log({ event: revision }))
  const path = await ctx.settings.prepareDocument()
  log({ prepared: path, revision: ctx.settings.describe()[0].revision })
  const polling = setInterval(() => {
    const [view] = ctx.settings.describe()
    if (view.value.x !== 6) return
    log({ x: view.value.x, revision: view.revision })
    clearInterval(polling)
  }, 20)
}`,
    }])
    await until(() => log().length >= 1, 'the document')
    expect(log()[0]).toEqual({ prepared: join(dataDir('edited'), 'settings.json'), revision: 0 })
    writeFileSync(join(dataDir('edited'), 'settings.json'), '{"x":6}')
    await until(() => log().some((entry) => (entry as { x?: number }).x === 6), 'the edit')
    expect(log()).toContainEqual({ event: 1 })
    expect(log()).toContainEqual({ x: 6, revision: 1 })
  })

  it('declares nothing for a plugin without a Config', async () => {
    const { log } = await start([{
      name: 'bare',
      source: `${PRELUDE}
export const name = 'bare'
export const inject = ['settings']
export async function apply(ctx, config) {
  log({ config: config ?? null, views: ctx.settings.describe() })
  await ctx.settings.update('bare', {}).catch((error) => log(error.message))
}`,
    }], (_dir, dataDir) => {
      mkdirSync(dataDir('bare'), { recursive: true })
      writeFileSync(join(dataDir('bare'), 'settings.json'), '{"ignored":true}')
    })
    expect(log()).toEqual([{ config: null, views: [] }, 'No configurable plugin entry "bare"'])
  })
})

describe.skipIf(!existsSync(RUNNER))('domain/changed', () => {
  it('reaches only the plugin that owns the domain, and cannot be forged with ctx.emit', async () => {
    const { log } = await start([
      {
        name: 'owner',
        source: `${PRELUDE}
import { defineDomain, domainTable } from '@ftai/plugin-sdk/host'
const SCHEMA = { parse: (value) => value, safeParse: () => ({ success: true }) }
const NOTES = defineDomain({ name: 'notes', version: 1, global: { schema: { parse: (value) => value, safeParse: (value) => ({ success: value !== null }) }, initial: 0 }, tables: { items: domainTable(SCHEMA) } })
export const name = 'owner'
export const inject = ['storageDomain']
export async function apply(ctx) {
  ctx.on('domain/changed', (change) => { log({ owner: change }); throw new Error('a listener failing does not undo the write') })
  ctx.on('domain/changed', (change) => log({ second: change.key }))
  const domain = await ctx.storageDomain.open(NOTES)
  await domain.table('items').put('k', { v: 1 })
  await domain.table('items').delete('k')
  await domain.global.set(2)
  log({ wrote: domain.global.get() })
}`,
      },
      {
        name: 'other',
        source: `${PRELUDE}
export const name = 'other'
export const inject = ['storageDomain']
export function apply(ctx) {
  ctx.on('domain/changed', (change) => log({ other: change }))
  ctx.on('settings/document-updated', (ns) => log({ other: ns }))
  ctx.emit('domain/changed', { domain: 'forged', table: '', key: '', operation: 'deleted' })
}`,
      },
    ])
    expect(log()).toEqual([
      { owner: { domain: 'notes', table: 'items', key: 'k', operation: 'put', value: { v: 1 } } },
      { second: 'k' },
      { owner: { domain: 'notes', table: 'items', key: 'k', operation: 'deleted' } },
      { second: 'k' },
      { owner: { domain: 'notes', table: '', key: '', operation: 'put', value: 2 } },
      { second: '' },
      { wrote: 2 },
    ])
  })
})

describe.skipIf(!existsSync(RUNNER))('ctx.invocation', () => {
  it('is the call inside a remote method (streams included) and undefined outside', async () => {
    const { host, log } = await start([{
      name: 'remote-probe',
      source: `${PRELUDE}
import { Service } from 'cordis'
import { TypertRemoteService, Remote } from '@ftai/plugin-sdk/host'
const view = (invocation) => invocation === undefined ? null : { request: invocation.request, service: invocation.service, signal: invocation.signal instanceof AbortSignal }
class Probe extends TypertRemoteService {
  constructor(ctx) { super(ctx, 'probe', { namespace: 'probeNs' }) ; log({ constructing: view(ctx.invocation) }) }
  async ask(a, b) {
    await new Promise((wake) => setTimeout(wake, 5))
    // 经过异步之后，方法里与它调用的函数里都读得到
    return { self: view(this.ctx.invocation), helper: readLater(this.ctx) }
  }
  async say(text) { return text }
  async *follow(n) {
    yield view(this.ctx.invocation)
    await new Promise((wake) => setTimeout(wake, 5))
    yield view(this.ctx.invocation)
  }
}
const readLater = (ctx) => view(ctx.invocation)
Remote(Probe.prototype.ask)
Remote({ mode: 'stream' })(Probe.prototype.follow)
Remote({ name: 'echo' })(Probe.prototype.say)
export default Probe
`,
    }])
    const mount = await host.take((message) => message.method === 'service.call' && message.params?.['service'] === 'pluginRemote')
    host.send({ id: mount.id!, result: null })
    const registration = mount.params!['registration'] as number
    expect(log()).toEqual([{ constructing: null }])

    const asking = host.request('callback', { registration, call: 1, input: { method: 'ask', args: [1, 'two'] } })
    const answer = (await host.reply(asking)).result as { ok: boolean; value: { self: unknown; helper: unknown } }
    const expected = { request: { namespace: 'probeNs', method: 'ask', args: [1, 'two'] }, service: 'probe', signal: true }
    expect(answer).toEqual({ ok: true, value: { self: expected, helper: expected } })
    // 选项里的 name 是调用名（dsh 0.2.1-rc.4 起的写法），方法名调不到
    const echoed = host.request('callback', { registration, call: 3, input: { method: 'echo', args: ['hi'] } })
    expect((await host.reply(echoed)).result).toEqual({ ok: true, value: 'hi' })

    const following = host.request('callback', { registration, call: 2, stream: true, input: { method: 'follow', args: [3] } })
    const expectedStream = { request: { namespace: 'probeNs', method: 'follow', args: [3] }, service: 'probe', signal: true }
    for (let index = 0; index < 2; index += 1) {
      const item = await host.take((message) => message.method === 'callback.item')
      expect(item.params).toEqual({ call: 2, item: { ok: true, value: expectedStream } })
    }
    await host.reply(following)
  })
})

describe.skipIf(!existsSync(RUNNER))('exit', () => {
  const FLUSH = `${PRELUDE}
import { defineDomain, domainTable } from '@ftai/plugin-sdk/host'
const NOTES = defineDomain({ name: 'notes', version: 1, tables: { items: domainTable({ parse: (value) => value, safeParse: () => ({ success: true }) }) } })
export const name = 'flushing'
export const inject = ['storageDomain', 'subprocess']
export async function apply(ctx) {
  const table = (await ctx.storageDomain.open(NOTES)).table('items')
  ctx.on('exit', async (signal) => {
    log({ exit: signal })
    // 听到 exit 才写的，也要落盘
    void table.put('at-exit', { v: 1 })
  })
  ctx.effect(() => () => log('effect ran'))
  const child = ctx.subprocess.spawn({ argv: ['sh', '-c', "trap '' TERM; echo $$ > __DIR__/pid; while :; do sleep 0.05; done"], cwd: '__DIR__', stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }, graceMs: 100 })
  log({ spawned: child !== undefined })
}`

  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  it.skipIf(process.platform === 'win32')('notifies with SIGTERM, runs effects, flushes writes and kills subprocesses before answering', async () => {
    const { host, log, dataDir, dir } = await start([{ name: 'flushing', source: FLUSH }])
    await until(() => existsSync(join(dir, 'pid')) && readFileSync(join(dir, 'pid'), 'utf8').trim() !== '', 'the subprocess')
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    await host.reply(host.request('exit', null))
    expect(log()).toEqual([{ spawned: true }, { exit: 'SIGTERM' }, 'effect ran'])
    expect(JSON.parse(readFileSync(join(dataDir('flushing'), 'storages', 'notes.json'), 'utf8')).tables.items).toEqual({ 'at-exit': { v: 1 } })
    expect(isAlive(pid)).toBe(false)
  })

  it('leaves the agents it holds to the host: winding down does not stop their running turns', async () => {
    const { host, log } = await start([{
      name: 'holding',
      source: `${PRELUDE}
export const name = 'holding'
export const inject = ['agents']
export function apply(ctx) {
  ctx.on('exit', () => log('heard'))
  void ctx.agents.resume({ resumeSessionId: 's1' }).then(() => log('held'))
}`,
    }])
    const resume = await host.take((message) => message.method === 'service.call' && message.params?.['service'] === 'agents' && message.params?.['method'] === 'resume')
    host.send({ id: resume.id!, result: { id: 's1' } })
    await until(() => log().includes('held'), 'the agent to be held')
    const exit = host.request('exit', null)
    await host.reply(exit)
    expect(log()).toContain('heard')
    await expect(host.take((message) => message.method === 'service.call' && message.params?.['method'] === 'dispose', 300)).rejects.toThrow(/timed out/)
  })

  it('answers within its own limit even when listeners and effects never finish, and still runs the other plugins', async () => {
    const { host, log } = await start([
      {
        name: 'stuck',
        source: `${PRELUDE}
export const name = 'stuck'
export function apply(ctx) {
  ctx.on('exit', () => new Promise(() => {}))
  ctx.effect(() => () => new Promise(() => {}))
}`,
      },
      {
        name: 'healthy',
        source: `${PRELUDE}
export const name = 'healthy'
export function apply(ctx) {
  ctx.on('exit', () => log('heard'))
  ctx.effect(() => () => log('cleaned'))
}`,
      },
      {
        name: 'throwing',
        source: `${PRELUDE}
export const name = 'throwing'
export function apply(ctx) {
  ctx.on('exit', () => { throw new Error('listener failed') })
}`,
      },
    ])
    const started = Date.now()
    await host.reply(host.request('exit', null))
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(3000)
    expect(elapsed).toBeGreaterThanOrEqual(2000)
    expect(log()).toEqual(['heard', 'cleaned'])
  })

  it('does not start a reload once winding down', async () => {
    const { host, log } = await start([{
      name: 'late',
      source: `${PRELUDE}${CONFIG}
export const name = 'late'
export const inject = ['settings']
let generation = 0
export function apply(ctx) {
  log({ generation: ++generation })
  ctx.on('exit', () => ctx.settings.update('late', { x: 3 }))
}`,
    }])
    await host.reply(host.request('exit', null))
    await new Promise((wake) => setTimeout(wake, 100))
    expect(log()).toEqual([{ generation: 1 }])
  })

  it.skipIf(process.platform === 'win32')('winds down and exits on its own when the host is gone (stdin ends)', async () => {
    const { child, log, dir } = await start([{ name: 'flushing', source: FLUSH }])
    await until(() => existsSync(join(dir, 'pid')) && readFileSync(join(dir, 'pid'), 'utf8').trim() !== '', 'the subprocess')
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    const exited = new Promise<number | null>((resolve) => { child.once('exit', (code) => { resolve(code) }) })
    child.stdin.end()
    await expect(exited).resolves.toBe(0)
    expect(log()).toEqual([{ spawned: true }, { exit: 'SIGTERM' }, 'effect ran'])
    expect(isAlive(pid)).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('keeps the protocol clean when a subprocess inherits stdout', async () => {
    const { host, log } = await start([{
      name: 'noisy',
      source: `${PRELUDE}
export const name = 'noisy'
export const inject = ['subprocess']
export async function apply(ctx) {
  const child = ctx.subprocess.spawn({ argv: ['sh', '-c', 'echo not-a-protocol-line'], cwd: '__DIR__', stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }, graceMs: 100 })
  await child.done
  log('done')
}`,
    }])
    // 非 JSON 的一行写进协议的话，假宿主解析时就炸了；能答复说明协议还是干净的
    await host.reply(host.request('exit', null))
    expect(log()).toEqual(['done'])
  })
})

describe.skipIf(!existsSync(RUNNER))('ftai.plugins: rows of one package', () => {
  it('loads every row under the plugin\'s identity, with its own config, and disposes them together', async () => {
    const { host, failed, log } = await start([{
      name: 'bundle',
      source: `${PRELUDE}export const name = 'bundle'; export function apply(ctx) { log('main'); ctx.effect(() => () => log('main disposed')) }`,
      rows: [
        { config: { word: 'hi' }, source: `${PRELUDE}export const name = 'bundle-row'; export function apply(ctx, config) { log(config); ctx.effect(() => () => log('row disposed')) }` },
        { source: `${PRELUDE}${CONFIG}export const name = 'bundle-defaults'; export function apply(ctx, config) { log(config) }` },
      ],
    }])
    expect(failed).toEqual([])
    expect(log()).toEqual(expect.arrayContaining(['main', { word: 'hi' }, { x: 1 }]))
    await host.reply(host.request('plugins.disable', { name: 'bundle' }))
    expect(log()).toEqual(expect.arrayContaining(['main disposed', 'row disposed']))
  })

  it.each([
    ['throws', `export const name = 'broken-row'; export function apply() { throw new Error('row exploded') }`, 'row exploded'],
    // 只有普通导出、不是插件（`export *` 不转默认导出时就是这样）：cordis 同步抛错
    ['is not a plugin', `export const value = 1`, ''],
  ])('a row that %s takes the whole plugin down: the others stop, disabling and enabling do not leave a copy', async (_label, source, message) => {
    const { host, failed, log } = await start([{
      name: 'broken',
      source: `${PRELUDE}export const name = 'broken'; export function apply(ctx) { log('main'); ctx.effect(() => () => log('main disposed')) }`,
      rows: [{ source }],
    }])
    expect(failed).toMatchObject([{ name: 'broken', code: 'load_failed', message: expect.stringContaining(message) as unknown }])
    // 入口行可能还没来得及跑（同步抛错时）；跑过的都要撤销，不留活着的一份
    const alive = (): number => log().filter((entry) => entry === 'main').length - log().filter((entry) => entry === 'main disposed').length
    expect(alive()).toBe(0)
    await host.reply(host.request('plugins.disable', { name: 'broken' }))
    await host.reply(host.request('plugins.enable', { name: 'broken' }))
    expect(alive()).toBe(0)
  })
})

describe.skipIf(!existsSync(RUNNER))('cmdlineArgs, appExit and appReady', () => {
  const APP = `${PRELUDE}export const name = 'app'; export const inject = ['cmdlineArgs', 'appReady']
export function apply(ctx) {
  log({ args: ctx.cmdlineArgs.get() })
  ctx.appReady.onReady(() => log('ready'))
}`

  it('gives plugins what the launcher passed; ready waits for the host', async () => {
    const { host, failed, log } = await start([{ name: 'app', source: APP }], undefined, { FTAI_APP_ARGS: JSON.stringify(['--flag', 'x']) })
    expect(failed).toEqual([])
    expect(log()).toEqual([{ args: ['--flag', 'x'] }])
    host.send({ method: 'app.ready' })
    await until(() => log().length === 2, 'the ready listener')
    expect(log()[1]).toBe('ready')
  })

  it('without a launcher the arguments are empty', async () => {
    const { log } = await start([{ name: 'app', source: APP }])
    expect(log()).toEqual([{ args: [] }])
  })

  it('from a launcher, appExit reaches the host and ready no longer fires', async () => {
    const { host, log } = await start([{
      name: 'leaving',
      source: `${PRELUDE}export const name = 'leaving'; export const inject = ['appExit', 'appReady']
export function apply(ctx) { ctx.appReady.onReady(() => log('ready')); ctx.appExit(7) }`,
    }], undefined, { FTAI_APP_ARGS: '[]' })
    expect((await host.take((message) => message.method === 'app.exit')).params).toEqual({ code: 7 })
    host.send({ method: 'app.ready' })
    await host.reply(host.request('plugins.disable', { name: 'leaving' }))
    expect(log()).toEqual([])
  })

  it('in the app, appExit does not hold back the other plugins', async () => {
    const { host, log } = await start([
      { name: 'app', source: APP },
      { name: 'leaving', source: `export const name = 'leaving'; export const inject = ['appExit']; export function apply(ctx) { ctx.appExit(1) }` },
    ])
    host.send({ method: 'app.ready' })
    await until(() => log().length === 2, 'the ready listener')
    expect(log()[1]).toBe('ready')
  })

  it('takes the launcher variables out of what child processes inherit', async () => {
    const { log } = await start([{
      name: 'env',
      source: `${PRELUDE}export const name = 'env'; export function apply() { log({ args: process.env.FTAI_APP_ARGS ?? null, stdin: process.env.FTAI_APP_STDIN ?? null, stdout: process.env.FTAI_APP_STDOUT ?? null }) }`,
    }], undefined, { FTAI_APP_ARGS: '[]' })
    expect(log()).toEqual([{ args: null, stdin: null, stdout: null }])
  })

  // `ftai app` 的写法：stdin、stdout 各一个端点。宿主关掉 stdin 那个时插件读到结尾，还能接着往 stdout 写（Windows 的命名管道不能只关一半）
  it('with separate stdin and stdout endpoints the plugin sees the end of stdin and still writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ftai-stdio-'))
    const [inPath, outPath] = [join(dir, 'in.sock'), join(dir, 'out.sock')]
    let received = ''
    const input = createServer((socket) => { socket.end('hi\n') })
    const output = createServer((socket) => { socket.on('data', (chunk) => { received += chunk.toString() }) })
    await new Promise<void>((resolve) => { input.listen(inPath, resolve) })
    await new Promise<void>((resolve) => { output.listen(outPath, resolve) })
    try {
      await start([{
        name: 'echo',
        source: `export const name = 'echo'; export function apply() {
  process.stdin.on('data', (data) => process.stdout.write(data.toString().toUpperCase()))
  process.stdin.on('end', () => process.stdout.write('BYE\\n'))
}`,
      }], undefined, { FTAI_APP_ARGS: '[]', FTAI_APP_STDIN: inPath, FTAI_APP_STDOUT: outPath })
      await until(() => received.includes('BYE'), 'the end of stdin')
      expect(received).toBe('HI\nBYE\n')
    } finally {
      input.close()
      output.close()
    }
  })

  it('process.stdout reaches the launcher, every console method stays out of it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ftai-stdio-'))
    const [inPath, outPath] = [join(dir, 'in.sock'), join(dir, 'out.sock')]
    let received = ''
    const input = createServer(() => {})
    const output = createServer((socket) => { socket.on('data', (chunk) => { received += chunk.toString() }) })
    await new Promise<void>((resolve) => { input.listen(inPath, resolve) })
    await new Promise<void>((resolve) => { output.listen(outPath, resolve) })
    try {
      const { stderr } = await start([{
        name: 'noisy',
        source: `export const name = 'noisy'; export function apply() {
  console.log('LOG'); console.info('INFO'); console.debug('DEBUG'); console.dir({ DIR: 1 }); console.dirxml('DIRXML'); console.table([1])
  process.stdout.write('PROTOCOL\\n')
}`,
      }], undefined, { FTAI_APP_ARGS: '[]', FTAI_APP_STDIN: inPath, FTAI_APP_STDOUT: outPath })
      await until(() => received.includes('PROTOCOL'), 'the stdout endpoint')
      expect(received).toBe('PROTOCOL\n')
      expect(stderr()).toContain('DEBUG')
    } finally {
      input.close()
      output.close()
    }
  })
})
