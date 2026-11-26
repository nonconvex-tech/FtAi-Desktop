import { Context } from 'cordis'
import {
  AttachmentError, FsError, isImageAdmissionError, LlmError, RemoteError,
  type AttachmentStoreService, type FileSystemService, type FsTarget, type LlmService, type ToolExecution,
} from '@ftai/plugin-host-api'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ProtocolError } from '../src/connection.ts'
import { attachmentsService, fileSystemService, llmService } from '../src/host-services.ts'
import type { HostPort } from '../src/services.ts'

/** 假宿主：按「服务.方法」给答复（函数则按参数算出，抛错即宿主答复错误），记下调用、注册与流式调用。 */
function fakeHost(replies: Record<string, unknown>) {
  const calls: unknown[][] = []
  const registrations: { args: unknown[]; plugin: string | undefined; callback: ((input: unknown, signal: AbortSignal) => unknown) | undefined; disposed: boolean }[] = []
  const streams: unknown[][] = []
  const host: HostPort = {
    async call(service, method, args, plugin) {
      // 服务提供时读的快照不算插件的调用
      if (method !== 'imageLimits') calls.push([`${service}.${method}`, args, plugin])
      const reply = replies[`${service}.${method}`]
      return typeof reply === 'function' ? await (reply as (...args: unknown[]) => unknown)(...args) : reply
    },
    register(_service, _method, args, plugin, callback) {
      const registration = { args, plugin, callback, disposed: false }
      registrations.push(registration)
      return () => { registration.disposed = true }
    },
    async *stream(service, method, args, plugin, signal) {
      streams.push([`${service}.${method}`, args, plugin, signal])
      const reply = replies[`${service}.${method}`]
      if (typeof reply === 'function') {
        yield* (reply as (signal: AbortSignal | undefined) => AsyncIterable<unknown>)(signal)
        return
      }
      yield { type: 'text-delta', index: 0, text: 'hi' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
    pluginOf: (ctx: Context) => ctx.fiber.name,
  }
  return { host, calls, registrations, streams }
}

interface Services {
  fs: FileSystemService
  attachments: AttachmentStoreService
  llm: LlmService
}

/** 在真的 cordis 上下文里提供三个服务，交给名为 consumer 的插件用；返回它的 fiber（撤销它即撤销它的注册）。 */
async function consume(host: HostPort, use: (services: Services) => Promise<void>) {
  const root = new Context()
  // 附件服务要先从宿主读快照才算提供
  await Promise.all([root.plugin(fileSystemService(host)), root.plugin(attachmentsService(host)), root.plugin(llmService(host))])
  let failure: unknown
  const fiber = root.plugin({
    name: 'consumer',
    inject: ['fs', 'attachments', 'llm'],
    async apply(ctx: Context) {
      await use(ctx as unknown as Services).catch((error: unknown) => { failure = error })
    },
  })
  await fiber
  if (failure !== undefined) throw failure
  return fiber
}

const target: FsTarget = { targetKey: '/w/a.docx', displayPath: 'a.docx' }
const execution = { token: 't1' } as ToolExecution

describe('ctx.fs', () => {
  it('resolves, stats and reads through the host; processPath is synchronous', async () => {
    const { host, calls } = fakeHost({
      'fs.resolve': { target, processPath: '/w/a.docx' },
      'fs.stat': (t: FsTarget) => (t.targetKey === target.targetKey ? { version: 'v1', type: 'file', size: 3 } : null),
      'fs.readBytes': 'AQL/',
    })
    await consume(host, async ({ fs }) => {
      const resolved = await fs.resolve('a.docx', { cwd: '/w' })
      expect(resolved).toEqual(target)
      expect(fs.processPath(resolved)).toBe('/w/a.docx')
      // 复制过的目标退回绝对路径的 targetKey；不是绝对路径的没有进程路径
      expect(fs.processPath({ ...target })).toBe('/w/a.docx')
      expect(fs.processPath(JSON.parse(JSON.stringify(target)))).toBe('/w/a.docx')
      expect(() => fs.processPath({ targetKey: 'remote:x', displayPath: 'x' })).toThrow('ctx.fs.processPath()')
      expect(await fs.stat(resolved)).toEqual({ version: 'v1', type: 'file', size: 3 })
      expect(await fs.stat({ targetKey: '/w/b', displayPath: 'b' })).toBeUndefined()
      const bytes = await fs.readBytes(resolved, undefined, 64)
      expect(bytes).toBeInstanceOf(Uint8Array)
      expect([...bytes]).toEqual([1, 2, 255])
      await fs.resolve('/abs')
    })
    expect(calls).toEqual([
      ['fs.resolve', ['a.docx', '/w'], 'consumer'],
      ['fs.stat', [target], 'consumer'],
      ['fs.stat', [{ targetKey: '/w/b', displayPath: 'b' }], 'consumer'],
      ['fs.readBytes', [target, 64], 'consumer'],
      ['fs.resolve', ['/abs', null], 'consumer'],
    ])
  })

  it('writes bytes with the execution token and the expected condition', async () => {
    const { host, calls } = fakeHost({ 'fs.writeBytes': { operation: 'update', version: 'v2' } })
    await consume(host, async ({ fs }) => {
      const written = await fs.writeBytes(target, new Uint8Array([104, 105]), { execution, expected: { kind: 'replaceIfVersion', version: 'v1' } })
      expect(written).toEqual({ operation: 'update', version: 'v2' })
      await fs.writeBytes(target, new TextEncoder().encode('new'))
    })
    expect(calls).toEqual([
      ['fs.writeBytes', [target, 'aGk=', 't1', { kind: 'replaceIfVersion', version: 'v1' }], 'consumer'],
      ['fs.writeBytes', [target, 'bmV3', null, null], 'consumer'],
    ])
  })

  it('writes text as UTF-8 through writeBytes, with the same options', async () => {
    const { host, calls } = fakeHost({
      'fs.writeBytes': (_target: FsTarget, _data: string, _token: string | null, expected: { kind: string } | null) => {
        if (expected?.kind === 'createIfAbsent') throw new ProtocolError('FS_STALE_VERSION', 'file already exists')
        return { operation: 'update', version: 'v2' }
      },
    })
    await consume(host, async ({ fs }) => {
      expect(await fs.writeText(target, '你好', { execution })).toEqual({ operation: 'update', version: 'v2' })
      await fs.writeText(target, '')
      const stale = await fs.writeText(target, 'x', { expected: { kind: 'createIfAbsent' } }).catch((error: unknown) => error)
      expect(stale).toBeInstanceOf(FsError)
      expect(stale).toMatchObject({ code: 'FS_STALE_VERSION' })
      await expect(fs.writeText(target, 'x', { signal: AbortSignal.abort(new Error('before')) })).rejects.toThrow('before')
    })
    expect(calls).toEqual([
      ['fs.writeBytes', [target, Buffer.from('你好').toString('base64'), 't1', null], 'consumer'],
      ['fs.writeBytes', [target, '', null, null], 'consumer'],
      ['fs.writeBytes', [target, 'eA==', null, { kind: 'createIfAbsent' }], 'consumer'],
    ])
  })

  it('maps an absolute host path to itself without asking the host', async () => {
    const { host, calls } = fakeHost({})
    await consume(host, async ({ fs }) => {
      const absolute = process.platform === 'win32' ? 'C:\\w\\a.docx' : '/w/a.docx'
      expect(fs.processPathFromHostPath(absolute)).toBe(absolute)
      expect(fs.processPathFromHostPath('a.docx')).toBeUndefined()
    })
    expect(calls).toEqual([])
  })

  it('turns FS_* codes into FsError and leaves protocol failures alone', async () => {
    const { host } = fakeHost({
      'fs.readBytes': () => { throw new ProtocolError('FS_TOO_LARGE', 'file exceeds 64 bytes') },
      'fs.stat': () => { throw new ProtocolError('unavailable', 'service `fs` is not available') },
    })
    await consume(host, async ({ fs }) => {
      const tooLarge = await fs.readBytes(target, undefined, 64).catch((error: unknown) => error)
      expect(tooLarge).toBeInstanceOf(FsError)
      expect(tooLarge).toMatchObject({ code: 'FS_TOO_LARGE', message: 'file exceeds 64 bytes' })
      const unavailable = await fs.stat(target).catch((error: unknown) => error)
      expect(unavailable).toBeInstanceOf(ProtocolError)
    })
  })

  it('checks the signal before asking the host and before handing out what it read', async () => {
    let release: () => void = () => {}
    const { host, calls } = fakeHost({
      'fs.stat': () => new Promise((resolve) => { release = () => { resolve({ version: 'v1', type: 'file' }) } }),
      'fs.writeBytes': { operation: 'create', version: 'v1' },
    })
    await consume(host, async ({ fs }) => {
      const aborted = AbortSignal.abort(new Error('before'))
      await expect(fs.stat(target, aborted)).rejects.toThrow('before')
      await expect(fs.writeBytes(target, new Uint8Array(), { signal: aborted })).rejects.toThrow('before')
      expect(calls).toEqual([])

      const controller = new AbortController()
      const reading = fs.stat(target, controller.signal)
      controller.abort(new Error('while reading'))
      release()
      await expect(reading).rejects.toThrow('while reading')
    })
  })
})

describe('ctx.attachments', () => {
  it('sends images as base64 and keeps the attachment codes', async () => {
    const ref = { attachmentId: 'sha256:ab', mediaType: 'image/png', bytes: 2, width: 1, height: 1 }
    const { host, calls } = fakeHost({
      'attachments.saveImages': (images: { data: string }[]) => {
        if (images.length > 1) throw new ProtocolError('TOO_MANY_IMAGES', 'too many images')
        if (images[0]?.data === '') throw new ProtocolError('ATTACHMENT_WRITE_FAILED', 'disk full')
        return [ref]
      },
    })
    await consume(host, async ({ attachments }) => {
      expect(await attachments.saveImages([{ data: new Uint8Array([137, 80]), mediaType: 'image/png' }])).toEqual([ref])
      const image = { data: new Uint8Array([1]), mediaType: 'image/png' as const, name: 'page.png' }
      const tooMany = await attachments.saveImages([image, image]).catch((error: unknown) => error)
      expect(tooMany).toBeInstanceOf(AttachmentError)
      expect(isImageAdmissionError(tooMany)).toBe(true)
      const failed = await attachments.saveImages([{ data: new Uint8Array(), mediaType: 'image/png' }]).catch((error: unknown) => error)
      expect(failed).toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })
      expect(isImageAdmissionError(failed)).toBe(false)
    })
    expect(calls[0]).toEqual(['attachments.saveImages', [[{ data: 'iVA=', mediaType: 'image/png' }]], 'consumer'])
    expect(calls[1]?.[1]).toEqual([[{ data: 'AQ==', mediaType: 'image/png', name: 'page.png' }, { data: 'AQ==', mediaType: 'image/png', name: 'page.png' }]])
  })
})

describe('ctx.llm', () => {
  it('registers routes on the caller scope with the credentials callback', async () => {
    const { host, registrations } = fakeHost({})
    const route = { provider: 'demo', displayName: 'Demo', models: [] }
    const fiber = await consume(host, async ({ llm }) => {
      llm.registerRoute(route, (provider) => ({ baseUrl: `https://${provider}.test`, headers: {} }))
    })
    expect(registrations).toHaveLength(1)
    expect(registrations[0]).toMatchObject({ args: [route], plugin: 'consumer', disposed: false })
    expect(await registrations[0]?.callback?.('demo', new AbortController().signal)).toEqual({ baseUrl: 'https://demo.test', headers: {} })
    await fiber.dispose()
    expect(registrations[0]?.disposed).toBe(true)
  })

  it('registers adapters with a token: replace goes to the same registration, errors come from ready', async () => {
    const { host, calls, registrations } = fakeHost({
      'llm.replaceAdapterRoutes': () => { throw new ProtocolError('DUPLICATE_ADAPTER', 'already registered') },
    })
    const route = { provider: 'own', displayName: 'Own', models: [] }
    const seen: unknown[] = []
    const fiber = await consume(host, async ({ llm }) => {
      expect(() => llm.registerAdapter([], { stream: async function* () {} })).toThrow(LlmError)
      const handle = llm.registerAdapter([route], {
        async *stream(options) {
          seen.push(options)
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      })
      await handle.ready
      const failed = await handle.replace([route]).catch((error: unknown) => error)
      expect(failed).toBeInstanceOf(LlmError)
      expect(failed).toMatchObject({ code: 'DUPLICATE_ADAPTER' })
    })
    const [token, routes] = registrations[0]?.args as [string, unknown]
    expect(routes).toEqual([route])
    expect(calls[0]).toEqual(['llm.replaceAdapterRoutes', [token, [route]], 'consumer'])
    // 回调的结果是流；请求冻结，带着这次调用的 signal
    const controller = new AbortController()
    const stream = registrations[0]?.callback?.({ provider: 'own', model: 'm', messages: [] }, controller.signal) as AsyncIterable<unknown>
    const chunks: unknown[] = []
    for await (const chunk of stream) chunks.push(chunk)
    expect(chunks).toEqual([{ type: 'finish', reason: { kind: 'stop' } }])
    expect(seen[0]).toMatchObject({ provider: 'own', signal: controller.signal })
    expect(Object.isFrozen(seen[0])).toBe(true)
    await fiber.dispose()
    expect(registrations[0]?.disposed).toBe(true)
  })

  it('declares configurable providers: an empty list throws right away', async () => {
    const { host, calls, registrations } = fakeHost({ 'llm.replaceConfigurableProviders': null, 'llm.listConfigurableProviders': [] })
    const entry = { provider: 'p', displayName: 'P', settingsNs: 'ns', settingsPath: [] }
    await consume(host, async ({ llm }) => {
      let error: unknown
      try { llm.registerConfigurableProviders([]) } catch (thrown) { error = thrown }
      expect(error).toMatchObject({ code: 'INVALID_DIRECTORY' })
      const handle = llm.registerConfigurableProviders([entry])
      await handle.replace([])
      expect(await llm.listConfigurableProviders()).toEqual([])
    })
    const [token] = registrations[0]?.args as [string]
    expect(calls[0]).toEqual(['llm.replaceConfigurableProviders', [token, []], 'consumer'])
  })

  it('wraps discovery failures for remote callers', async () => {
    const { host } = fakeHost({
      'llm.discoverModels': () => { throw new ProtocolError('DISCOVERY_FAILED', 'endpoint refused') },
    })
    await consume(host, async ({ llm }) => {
      const failed = await llm.discoverModels('ns', { baseURL: 'http://x.test' }).catch((error: unknown) => error)
      expect(failed).toBeInstanceOf(LlmError)
      const rejected = await llm.remoteDiscoverModels('ns', { baseURL: 'http://x.test' }).catch((error: unknown) => error)
      expect(rejected).toBeInstanceOf(RemoteError)
      expect(rejected).toMatchObject({ code: 'llm/model-discovery-rejected', message: 'endpoint refused', details: { settingsNs: 'ns', baseURL: 'http://x.test' } })
    })
  })

  it('reads pricing as data: no declaration is undefined', async () => {
    const { host } = fakeHost({ 'llm.imageRequestPricing': (_provider: string, model: string) => (model === 'm' ? { baseTokens: 1 } : null) })
    await consume(host, async ({ llm }) => {
      expect(await llm.imageRequestPricing('p', 'm')).toEqual({ baseTokens: 1 })
      expect(await llm.imageRequestPricing('p', 'other')).toBeUndefined()
    })
  })

  it('prepares a call in two steps: configure runs here, on frozen copies, and the handle dispatches once', async () => {
    const model = { provider: 'p', id: 'm', name: 'M', inputModalities: ['text'], context: { contextWindow: 10 }, reasoning: { efforts: [{ id: 'low', name: 'low' }] } }
    const config = { provider: 'p', model: 'm', reasoningEffort: 'low', temperature: 0.5 }
    const { host, calls, streams } = fakeHost({
      'llm.bindCall': { id: 'call-1', model },
      'llm.configureBoundCall': { config, retryPolicy: { mode: 'normal' }, adapterDefaults: {}, context: { contextWindow: 10 }, inputModalities: ['text'] },
    })
    await consume(host, async ({ llm }) => {
      const prepared = await llm.prepareCall({ provider: 'p', model: 'm', temperature: 0.5 }, undefined, (controls, info) => {
        expect(Object.isFrozen(controls)).toBe(true)
        expect(Object.isFrozen(info)).toBe(true)
        return { ...controls, reasoningEffort: info.reasoning?.efforts[0]?.id ?? '' }
      })
      expect(prepared.config).toEqual(config)
      expect(() => prepared.stream({ provider: 'p', model: 'm', messages: [] })).toThrow(LlmError)
      const chunks: unknown[] = []
      for await (const chunk of prepared.stream({ ...config, messages: [] })) chunks.push(chunk)
      expect(chunks).toHaveLength(2)
      expect(() => prepared.stream({ ...config, messages: [] })).toThrow(LlmError)
    })
    expect(calls.map(([method]) => method)).toEqual(['llm.bindCall', 'llm.configureBoundCall'])
    expect(calls[1]?.[1]).toEqual(['call-1', config])
    expect(streams[0]?.[0]).toBe('llm.streamPrepared')
    expect(streams[0]?.[1]).toEqual(['call-1', { ...config, messages: [] }])
  })

  it('resolves model info and turns model codes into LlmError', async () => {
    const info = { provider: 'managed-ext', id: 'ocr', name: 'OCR', inputModalities: ['text', 'image'], context: { contextWindow: 8192 } }
    const { host, calls } = fakeHost({
      'llm.resolveModelInfo': (provider: string, model: string) => {
        if (model !== 'ocr') throw new ProtocolError('UNKNOWN_MODEL', `pi-ai provider "${provider}" has no configured model "${model}"`)
        return info
      },
    })
    await consume(host, async ({ llm }) => {
      expect(await llm.resolveModelInfo('managed-ext', 'ocr')).toEqual(info)
      const unknown = await llm.resolveModelInfo('managed-ext', 'nope').catch((error: unknown) => error)
      expect(unknown).toBeInstanceOf(LlmError)
      expect(unknown).toMatchObject({ code: 'UNKNOWN_MODEL', failure: { code: 'UNKNOWN_MODEL', message: 'pi-ai provider "managed-ext" has no configured model "nope"' } })
    })
    expect(calls[0]).toEqual(['llm.resolveModelInfo', ['managed-ext', 'ocr'], 'consumer'])
  })

  it('streams through the host with the signal taken out of the request', async () => {
    const { host, streams } = fakeHost({})
    const controller = new AbortController()
    const chunks: unknown[] = []
    await consume(host, async ({ llm }) => {
      const request = { provider: 'p', model: 'm', system: 's', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }], maxTokens: 8 }
      for await (const chunk of llm.stream({ ...request, signal: controller.signal })) chunks.push(chunk)
    })
    expect(chunks).toEqual([{ type: 'text-delta', index: 0, text: 'hi' }, { type: 'finish', reason: { kind: 'stop' } }])
    expect(streams).toEqual([[
      'llm.stream',
      [{ provider: 'p', model: 'm', system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 8 }],
      'consumer',
      controller.signal,
    ]])
  })
})

describe('ctx.fs (phase 2)', () => {
  const resolved = { 'fs.resolve': { target, processPath: '/w/a.docx' } }

  it('computes fileUrl and contains in the plugin process', async () => {
    const dir: FsTarget = { targetKey: '/w', displayPath: 'w' }
    const { host, calls } = fakeHost({
      'fs.resolve': (path: string) => ({ target: path === 'w' ? dir : target, processPath: path === 'w' ? '/w' : '/w/a.docx' }),
    })
    await consume(host, async ({ fs }) => {
      const parent = await fs.resolve('w')
      const child = await fs.resolve('a')
      expect(fs.fileUrl(child)).toBe(pathToFileURL('/w/a.docx').href)
      expect(fs.contains(parent, child)).toBe(true)
      expect(fs.contains(parent, parent)).toBe(true)
      expect(fs.contains(child, parent)).toBe(false)
      expect(fs.fileUrl({ ...child })).toBe(pathToFileURL('/w/a.docx').href)
      expect(fs.contains({ ...parent }, { ...child })).toBe(true)
    })
    expect(calls).toHaveLength(2)
  })

  it('sorts listings by name, and the entries work as targets', async () => {
    const entry = (name: string) => ({ name, type: 'file', target: { targetKey: `/w/${name}`, displayPath: name } })
    const { host } = fakeHost({ 'fs.listDir': [entry('b'), entry('a'), entry('C')] })
    await consume(host, async ({ fs }) => {
      const entries = await fs.listDir(target)
      expect(entries.map((item) => item.name)).toEqual(['a', 'b', 'C'])
      expect(fs.processPath(entries[0]!.target)).toBe('/w/a')
    })
  })

  it('reads lstat, text and byte ranges through the host', async () => {
    const { host, calls } = fakeHost({
      'fs.lstat': (path: string) => (path === 'gone' ? null : { version: 'v', type: 'symlink', size: 1 }),
      'fs.readText': 'hello',
      'fs.readByteRange': 'AQI=',
    })
    await consume(host, async ({ fs }) => {
      expect(await fs.lstat('link', { cwd: '/w' })).toEqual({ version: 'v', type: 'symlink', size: 1 })
      expect(await fs.lstat('gone')).toBeUndefined()
      expect(await fs.readText(target)).toBe('hello')
      expect([...await fs.readByteRange(target, { offset: 4, length: 2 })]).toEqual([1, 2])
    })
    expect(calls).toEqual([
      ['fs.lstat', ['link', '/w'], 'consumer'],
      ['fs.lstat', ['gone', null], 'consumer'],
      ['fs.readText', [target], 'consumer'],
      ['fs.readByteRange', [target, 4, 2], 'consumer'],
    ])
  })

  it('stops reading text when the caller stops asking, and fails with the error of the chunk', async () => {
    const texts: Record<number, unknown> = { 0: { text: 'ab', nextOffset: 2 }, 2: { text: 'cd', nextOffset: 4 }, 4: {} }
    const { host, calls } = fakeHost({ 'fs.readTextChunk': (_target: FsTarget, offset: number) => texts[offset] })
    await consume(host, async ({ fs }) => {
      const read: string[] = []
      for await (const chunk of await fs.streamText(target)) read.push(chunk)
      expect(read).toEqual(['ab', 'cd'])
      for await (const chunk of await fs.streamText(target)) {
        expect(chunk).toBe('ab')
        break
      }
    })
    // 第一次读到底 3 次，第二次只要了一块
    expect(calls).toHaveLength(4)
    const failing = fakeHost({ 'fs.readTextChunk': () => { throw new ProtocolError('FS_NOT_TEXT', 'binary') } })
    await consume(failing.host, async ({ fs }) => {
      const iterator = (await fs.streamText(target))[Symbol.asyncIterator]()
      const failure = await iterator.next().catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(FsError)
      expect(failure).toMatchObject({ code: 'FS_NOT_TEXT' })
    })
  })

  it('edits with the execution token and the expected version', async () => {
    const outcome = { version: 'v2', before: 'a', after: 'b' }
    const { host, calls } = fakeHost({ 'fs.editText': outcome })
    const edit = { oldString: 'a', newString: 'b', replaceAll: false }
    await consume(host, async ({ fs }) => {
      expect(await fs.editText(target, edit, { execution, expected: { version: 'v1' } })).toEqual(outcome)
      await fs.editText(target, edit)
      await expect(fs.editText(target, edit, { signal: AbortSignal.abort(new Error('before')) })).rejects.toThrow('before')
    })
    expect(calls).toEqual([
      ['fs.editText', [target, edit, 't1', 'v1'], 'consumer'],
      ['fs.editText', [target, edit, null, null], 'consumer'],
    ])
  })

  it('hands the signal to reads and reports its reason when it fires', async () => {
    const started: unknown[] = []
    const { host } = fakeHost({})
    const call = host.call.bind(host)
    host.call = (service, method, args, plugin, signal) => {
      if (method !== 'readText') return call(service, method, args, plugin, signal)
      started.push(signal)
      // 同真的宿主：丢掉这次调用，答复 cancelled
      return new Promise((_resolve, reject) => { signal!.addEventListener('abort', () => { reject(new ProtocolError('cancelled', 'cancelled')) }) })
    }
    await consume(host, async ({ fs }) => {
      const controller = new AbortController()
      const reading = fs.readText(target, controller.signal)
      controller.abort(new Error('stop reading'))
      await expect(reading).rejects.toThrow('stop reading')
    })
    expect(started).toHaveLength(1)
  })

  describe('watch', () => {
    /** 宿主的流：先 ready，之后每次 `push` 一条，`end` 让它结束；signal 中止时抛它的原因（同 streams.ts）。 */
    function watchStream() {
      const queue: string[] = ['ready']
      let wake: (() => void) | undefined
      let ended = false
      return {
        push(frame: string) { queue.push(frame); wake?.() },
        end() { ended = true; wake?.() },
        async *stream(signal: AbortSignal | undefined) {
          for (;;) {
            signal?.throwIfAborted()
            if (queue.length > 0) { yield queue.shift(); continue }
            if (ended) return
            await new Promise<void>((resolve) => {
              wake = resolve
              signal?.addEventListener('abort', () => { resolve() }, { once: true })
            })
          }
        },
      }
    }

    const flush = () => new Promise((resolve) => { setTimeout(resolve, 5) })

    it('resolves once ready, reports changes and stops when closed', async () => {
      const source = watchStream()
      const { host, streams } = fakeHost({ ...resolved, 'fsWatch.watch': source.stream })
      await consume(host, async ({ fs }) => {
        const changes: (Error | undefined)[] = []
        const close = await fs.watch(await fs.resolve('a'), (error) => { changes.push(error) }, new AbortController().signal)
        source.push('changed')
        await flush()
        expect(changes).toEqual([undefined])
        await close()
        source.push('changed')
        await flush()
        expect(changes).toHaveLength(1)
      })
      expect(streams[0]!.slice(0, 3)).toEqual(['fsWatch.watch', ['/w/a.docx'], 'consumer'])
    })

    it('stops with the signal and with the scope of the caller, without reporting an error', async () => {
      const bySignal = watchStream()
      const signalled = fakeHost({ ...resolved, 'fsWatch.watch': bySignal.stream })
      const changes: unknown[] = []
      await consume(signalled.host, async ({ fs }) => {
        const controller = new AbortController()
        await fs.watch(await fs.resolve('a'), (error) => { changes.push(error) }, controller.signal)
        controller.abort()
        await flush()
        expect((signalled.streams[0]![3] as AbortSignal).aborted).toBe(true)
      })
      expect(changes).toEqual([])

      const byScope = watchStream()
      const scoped = fakeHost({ ...resolved, 'fsWatch.watch': byScope.stream })
      const fiber = await consume(scoped.host, async ({ fs }) => {
        await fs.watch(await fs.resolve('a'), (error) => { changes.push(error) }, new AbortController().signal)
      })
      expect((scoped.streams[0]![3] as AbortSignal).aborted).toBe(false)
      await fiber.dispose()
      expect((scoped.streams[0]![3] as AbortSignal).aborted).toBe(true)
      await flush()
      expect(changes).toEqual([])
    })

    it('reports an unexpected end to the callback', async () => {
      const source = watchStream()
      const { host } = fakeHost({ ...resolved, 'fsWatch.watch': source.stream })
      await consume(host, async ({ fs }) => {
        const changes: (Error | undefined)[] = []
        await fs.watch(await fs.resolve('a'), (error) => { changes.push(error) }, new AbortController().signal)
        source.end()
        await flush()
        expect(changes[0]).toBeInstanceOf(FsError)
        expect(changes[0]).toMatchObject({ code: 'FS_IO_ERROR' })
      })
    })

    it('fails when the host cannot start the watch', async () => {
      const { host } = fakeHost({
        ...resolved,
        // eslint-disable-next-line require-yield
        'fsWatch.watch': async function* () { throw new ProtocolError('FS_IO_ERROR', 'no watcher') },
      })
      await consume(host, async ({ fs }) => {
        const failure = await fs.watch(await fs.resolve('a'), () => {}, new AbortController().signal).catch((error: unknown) => error)
        expect(failure).toBeInstanceOf(FsError)
      })
    })
  })
})

describe('ctx.attachments (phase 2)', () => {
  const image = { attachmentId: 'sha256:aa', mediaType: 'image/png', width: 1, height: 1, bytes: 2 } as const
  const limits = { maxImageBytes: 1, maxImagesPerMessage: 2, maxMessageImageBytes: 3, maxImagePixels: 4, maxImageDimension: 5, mediaTypes: ['image/png'] }

  it('has the limits synchronously, read once when the service is provided', async () => {
    let reads = 0
    const { host } = fakeHost({ 'attachments.imageLimits': () => { reads += 1; return limits } })
    await consume(host, async ({ attachments }) => {
      expect(attachments.imageLimits).toEqual(limits)
      expect(Object.isFrozen(attachments.imageLimits)).toBe(true)
      expect(attachments.imageLimits).toEqual(limits)
    })
    expect(reads).toBe(1)
  })

  it('validates, saves and reads images with bytes as base64', async () => {
    const { host, calls } = fakeHost({
      'attachments.validateImage': (upload: { data: string }) => {
        if (upload.data === '') throw new ProtocolError('INVALID_IMAGE_BASE64', 'empty')
      },
      'attachments.saveImage': image,
      'attachments.readImage': 'iVA=',
      'attachments.imageHostPath': '/h/objects/aa',
    })
    await consume(host, async ({ attachments }) => {
      const input = { data: new Uint8Array([137, 80]), mediaType: 'image/png', name: 'a.png' } as const
      await attachments.validateImage(input)
      const refused = await attachments.validateImage({ data: new Uint8Array(), mediaType: 'image/png' }).catch((error: unknown) => error)
      expect(isImageAdmissionError(refused)).toBe(true)
      expect(await attachments.saveImage(input)).toEqual(image)
      const stored = await attachments.readImage(image)
      expect(stored.ref).toEqual(image)
      expect([...stored.data]).toEqual([137, 80])
      expect(await attachments.imageHostPath(image)).toBe('/h/objects/aa')
    })
    expect(calls[0]).toEqual(['attachments.validateImage', [{ data: 'iVA=', mediaType: 'image/png', name: 'a.png' }], 'consumer'])
  })

  it('admits prompt content through the batch admission, keeping the order', async () => {
    const file = { attachmentId: 'sha256:bb', name: 'b.txt', bytes: 1 }
    const { host, calls } = fakeHost({ 'attachments.saveImages': [image] })
    await consume(host, async ({ attachments }) => {
      expect(await attachments.admitPromptContent([{ type: 'text', text: 'hi' }, { type: 'file', attachment: file }])).toEqual([{ type: 'text', text: 'hi' }, { type: 'file', attachment: file }])
      expect(await attachments.admitPromptContent([
        { type: 'text', text: 'hi' },
        { type: 'image', mediaType: 'image/png', data: 'iVA=' },
        { type: 'file', attachment: file },
      ])).toEqual([{ type: 'text', text: 'hi' }, { type: 'image', attachment: image }, { type: 'file', attachment: file }])
    })
    // 没有图片的那次不碰存储
    expect(calls.filter(([name]) => name === 'attachments.saveImages')).toEqual([
      ['attachments.saveImages', [[{ data: 'iVA=', mediaType: 'image/png' }]], 'consumer'],
    ])
  })

  it('saves files as canonical base64 through one host method', async () => {
    const file = { attachmentId: 'sha256:bb', name: 'b.txt', bytes: 2 }
    const { host, calls } = fakeHost({
      'attachments.saveFile': (upload: { data: string }) => {
        if (upload.data === 'bad') throw new ProtocolError('INVALID_FILE_BASE64', 'not canonical')
        return file
      },
      'attachments.fileHostPath': '/h/files/bb/b.txt',
    })
    await consume(host, async ({ attachments }) => {
      expect(await attachments.saveFile({ data: new Uint8Array([104, 105]), name: 'b.txt' })).toEqual(file)
      expect(await attachments.admitEncodedFile({ data: 'aGk=' })).toEqual(file)
      const refused = await attachments.admitEncodedFile({ data: 'bad' }).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(AttachmentError)
      expect(refused).toMatchObject({ code: 'INVALID_FILE_BASE64' })
      expect(await attachments.fileHostPath(file)).toBe('/h/files/bb/b.txt')
    })
    expect(calls.slice(0, 2)).toEqual([
      ['attachments.saveFile', [{ data: 'aGk=', name: 'b.txt' }], 'consumer'],
      ['attachments.saveFile', [{ data: 'aGk=' }], 'consumer'],
    ])
  })

  /** 假宿主的上传：`finishFile` 之后流给出引用；记下流有没有被丢掉。 */
  function fakeUpload(file: unknown, failing?: () => void) {
    let finish: () => void = () => {}
    const finished = new Promise<void>((resolve) => { finish = resolve })
    const state = { dropped: false, parts: [] as string[] }
    return {
      state,
      replies: {
        'attachments.uploadFile': async function* (signal: AbortSignal) {
          try {
            yield { kind: 'started', upload: 'u1' }
            await Promise.race([finished, new Promise((resolve) => { signal.addEventListener('abort', resolve) })])
            signal.throwIfAborted()
            yield { kind: 'saved', file }
          } finally {
            state.dropped = true
          }
        },
        'attachments.appendFile': (_upload: string, data: string) => {
          failing?.()
          state.parts.push(data)
        },
        'attachments.finishFile': () => { finish() },
      },
    }
  }

  it('uploads file streams in bounded chunks, then gets the reference from the stream', async () => {
    const file = { attachmentId: 'sha256:bb', name: 'b.bin', bytes: 70_000 }
    const upload = fakeUpload(file)
    const { host, calls, streams } = fakeHost(upload.replies)
    await consume(host, async ({ attachments }) => {
      const data = (async function* () {
        yield new Uint8Array(70_000)
        yield new Uint8Array(0)
        yield new Uint8Array(1)
      })()
      expect(await attachments.saveFileStream({ data, name: 'b.bin' })).toEqual(file)
    })
    expect(streams[0]!.slice(0, 3)).toEqual(['attachments.uploadFile', ['b.bin'], 'consumer'])
    // 大块拆开，空块不发
    expect(upload.state.parts.map((part) => Buffer.from(part, 'base64').byteLength)).toEqual([65_536, 4_464, 1])
    expect(calls.at(-1)).toEqual(['attachments.finishFile', ['u1'], 'consumer'])
    expect(upload.state.dropped).toBe(true)
  })

  it('drops the upload when the source fails, the signal fires or the host refuses a chunk', async () => {
    const failed = fakeUpload({})
    await consume(fakeHost(failed.replies).host, async ({ attachments }) => {
      const data = (async function* () {
        yield new Uint8Array(1)
        throw new Error('source failed')
      })()
      await expect(attachments.saveFileStream({ data })).rejects.toThrow('source failed')
    })
    expect(failed.state.dropped).toBe(true)

    const aborted = fakeUpload({})
    await consume(fakeHost(aborted.replies).host, async ({ attachments }) => {
      const controller = new AbortController()
      // 来源卡住时中止也要立刻生效
      const data = (async function* () {
        yield new Uint8Array(1)
        controller.abort(new Error('stop uploading'))
        await new Promise(() => {})
      })()
      await expect(attachments.saveFileStream({ data, signal: controller.signal })).rejects.toThrow('stop uploading')
    })
    expect(aborted.state.dropped).toBe(true)

    // 上传在宿主那边先失败（等块超时）：来源卡住也不再等
    const timedOut = fakeHost({
      'attachments.uploadFile': async function* () {
        yield { kind: 'started', upload: 'u1' }
        throw new ProtocolError('ATTACHMENT_WRITE_FAILED', 'no chunk in time')
      },
    })
    await consume(timedOut.host, async ({ attachments }) => {
      const data = (async function* () {
        yield new Uint8Array(0)
        await new Promise(() => {})
      })()
      const failure = await attachments.saveFileStream({ data }).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(AttachmentError)
      expect(failure).toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })
    })

    const refused = fakeUpload({}, () => { throw new ProtocolError('ATTACHMENT_WRITE_FAILED', 'gone') })
    await consume(fakeHost(refused.replies).host, async ({ attachments }) => {
      const data = (async function* () { yield new Uint8Array(1) })()
      const failure = await attachments.saveFileStream({ data }).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(AttachmentError)
      expect(failure).toMatchObject({ code: 'ATTACHMENT_WRITE_FAILED' })
    })
    expect(refused.state.dropped).toBe(true)
  })

  it('verifies file streams as they are read and ends with an error on a mismatch', async () => {
    const content = new TextEncoder().encode('hello world')
    const digest = createHash('sha256').update(content).digest('hex')
    const ref = { attachmentId: `sha256:${digest}`, name: 'a.txt', bytes: content.byteLength }
    const chunks: Record<number, string> = { 0: 'aGVsbG8g', 6: 'd29ybGQ=', 11: '' }
    const { host, calls } = fakeHost({ 'attachments.readFileChunk': (_ref: unknown, offset: number) => chunks[offset] })
    await consume(host, async ({ attachments }) => {
      const read: number[] = []
      for await (const chunk of attachments.readFileStream(ref)) read.push(...chunk)
      expect(new TextDecoder().decode(new Uint8Array(read))).toBe('hello world')
      // 引用的字节数或摘要不符：前面的块照样交出，迭代以损坏结束
      for (const wrong of [{ ...ref, bytes: 3 }, { ...ref, attachmentId: 'sha256:00' }]) {
        const iterator = attachments.readFileStream(wrong)[Symbol.asyncIterator]()
        expect((await iterator.next()).done).toBe(false)
        expect((await iterator.next()).done).toBe(false)
        const failure = await iterator.next().catch((error: unknown) => error)
        expect(failure).toBeInstanceOf(AttachmentError)
        expect(failure).toMatchObject({ code: 'ATTACHMENT_CORRUPT' })
      }
    })
    expect(calls[0]).toEqual(['attachments.readFileChunk', [ref, 0], 'consumer'])
  })

  it('reads request versions with bytes and the fixed sample format', async () => {
    const version = { variantId: 'sha256:cc', attachment: image, data: 'iVA=', mediaType: 'image/png', bytes: 2, width: 1, height: 1, hasAlpha: false }
    const { host, calls } = fakeHost({ 'attachments.readImageRequest': version })
    const request = { width: 8, height: 8, maxBytes: 1024 }
    await consume(host, async ({ attachments }) => {
      const read = await attachments.readImageRequest(image, request)
      expect([...read.data]).toEqual([137, 80])
      expect(read).toMatchObject({ variantId: 'sha256:cc', depth: 'uchar', space: 'srgb', hasAlpha: false, attachment: image })
    })
    expect(calls[0]).toEqual(['attachments.readImageRequest', [image, request], 'consumer'])
  })
})
