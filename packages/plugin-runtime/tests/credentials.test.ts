import { Context } from 'cordis'
import type { CredentialProvider, CredentialUpdate } from '@ftai/plugin-host-api'
import { describe, expect, it, vi } from 'vitest'
import { CredentialUpdates, credentialsService } from '../src/credentials.ts'
import { PluginEvents } from '../src/plugin-events.ts'
import type { HostPort } from '../src/services.ts'

/** 假宿主：按「服务.方法」给答复或流，记下调用（含调用方插件）。 */
function fakeHost(replies: Record<string, unknown>) {
  const calls: unknown[][] = []
  const host: HostPort = {
    async call(service, method, args, plugin) {
      calls.push([`${service}.${method}`, args, plugin])
      const reply = replies[`${service}.${method}`]
      return typeof reply === 'function' ? await (reply as (...args: unknown[]) => unknown)(...args) : reply
    },
    register() {
      throw new Error('credentials do not register')
    },
    stream(service, method, args, plugin, signal) {
      calls.push([`${service}.${method}`, args, plugin])
      return (replies[`${service}.${method}`] as (signal: AbortSignal | undefined, plugin: string | undefined) => AsyncIterable<unknown>)(signal, plugin)
    },
    pluginOf: (ctx: Context) => ctx.fiber.name,
  }
  return { host, calls }
}

/** 在真的 cordis 上下文里提供服务，交给名为 consumer 的插件用。 */
async function consume(host: HostPort, use: (credentials: CredentialProvider) => Promise<void>) {
  const root = new Context()
  await root.plugin(credentialsService(host))
  let failure: unknown
  await root.plugin({
    name: 'consumer',
    inject: ['credentials'],
    async apply(ctx: Context) {
      try {
        await use((ctx as unknown as { credentials: CredentialProvider }).credentials)
      } catch (error) {
        failure = error
      }
    },
  })
  if (failure !== undefined) throw failure
}

describe('ctx.credentials', () => {
  it('调用标明调用方插件，null 换回 undefined', async () => {
    const { host, calls } = fakeHost({
      'credentials.resolve': null,
      'credentials.readRecord': { kind: 'grant', payload: 1 },
      'credentials.describe': { configured: true, source: 'env', writable: true },
    })
    await consume(host, async (credentials) => {
      expect(await credentials.resolve('OPENAI_API_KEY')).toBeUndefined()
      expect(await credentials.readRecord('llm-pi-ai/openai')).toEqual({ kind: 'grant', payload: 1 })
      expect(await credentials.describe('OPENAI_API_KEY')).toEqual({ configured: true, source: 'env', writable: true })
      await credentials.set('OPENAI_API_KEY', 'sk')
    })
    expect(calls).toEqual([
      ['credentials.resolve', ['OPENAI_API_KEY'], 'consumer'],
      ['credentials.readRecord', ['llm-pi-ai/openai'], 'consumer'],
      ['credentials.describe', ['OPENAI_API_KEY'], 'consumer'],
      ['credentials.set', ['OPENAI_API_KEY', 'sk'], 'consumer'],
    ])
  })

  it('modifyRecord：拿到锁内的记录跑 mutate，交回结论后等宿主写下', async () => {
    let decide!: (record: unknown) => void
    const decided = new Promise((resolve) => { decide = resolve })
    const { host, calls } = fakeHost({
      'credentials.modifyRecord': async function* () {
        yield { kind: 'current', lease: '7', record: { kind: 'api-key', key: 'old' } }
        yield { kind: 'settled', record: await decided }
      },
      'credentials.commitRecord': (_lease: unknown, record: unknown) => { decide(record) },
    })
    await consume(host, async (credentials) => {
      const written = await credentials.modifyRecord('own/token', async (current) => {
        expect(current).toEqual({ kind: 'api-key', key: 'old' })
        return { kind: 'api-key', key: 'new' }
      })
      expect(written).toEqual({ kind: 'api-key', key: 'new' })
    })
    expect(calls).toContainEqual(['credentials.commitRecord', ['7', { kind: 'api-key', key: 'new' }], 'consumer'])
  })

  it('modifyRecord：mutate 抛错时不交回结论，撤下流', async () => {
    let released = false
    const { host, calls } = fakeHost({
      'credentials.modifyRecord': async function* () {
        try {
          yield { kind: 'current', lease: '1', record: null }
          await new Promise(() => {})
        } finally {
          released = true
        }
      },
    })
    await consume(host, async (credentials) => {
      await expect(credentials.modifyRecord('own/token', async (current) => {
        expect(current).toBeUndefined()
        throw new Error('refresh failed')
      })).rejects.toThrow('refresh failed')
    })
    expect(released).toBe(true)
    expect(calls.map((call) => call[0])).not.toContain('credentials.commitRecord')
  })

  it('modifyRecord：交回太晚、租约过期时抛宿主流的原因', async () => {
    const { host } = fakeHost({
      'credentials.modifyRecord': async function* () {
        yield { kind: 'current', lease: '1', record: null }
        throw new Error('credentials/modify-timeout')
      },
      'credentials.commitRecord': () => { throw new Error('credentials/lease-expired') },
    })
    await consume(host, async (credentials) => {
      await expect(credentials.modifyRecord('own/token', async () => undefined)).rejects.toThrow('credentials/modify-timeout')
    })
  })
})

describe('凭据事件', () => {
  /** 每个插件一条流，`push` 给某个插件的流送一条变化。 */
  function updatesHost() {
    const queues = new Map<string, { items: CredentialUpdate[]; wake?: () => void }>()
    const opened: string[] = []
    const closed: string[] = []
    const { host } = fakeHost({
      'credentials.updates': async function* (signal: AbortSignal, plugin: string) {
        opened.push(plugin)
        const queue: { items: CredentialUpdate[]; wake?: () => void } = { items: [] }
        queues.set(plugin, queue)
        signal.addEventListener('abort', () => queue.wake?.())
        try {
          while (!signal.aborted) {
            const item = queue.items.shift()
            if (item !== undefined) {
              yield item
              continue
            }
            await new Promise<void>((resolve) => { queue.wake = resolve })
          }
        } finally {
          closed.push(plugin)
        }
      },
    })
    const push = (plugin: string, update: CredentialUpdate) => {
      const queue = queues.get(plugin)!
      queue.items.push(update)
      queue.wake?.()
    }
    return { host, opened, closed, push }
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('每个在听的插件订阅一条只给它的流，变化交给它自己的监听者', async () => {
    const { host, opened, push } = updatesHost()
    const updates = new CredentialUpdates(host, new PluginEvents(), () => true)
    const a = vi.fn()
    const b = vi.fn()
    updates.listen('a', 'credentials/reference-updated', a)
    updates.listen('a', 'credentials/record-updated', a)
    updates.listen('b', 'credentials/reference-updated', b)
    await tick()
    // 一个插件只订阅一条
    expect(opened).toEqual(['a', 'b'])
    push('a', { kind: 'reference', reference: 'OPENAI_API_KEY' })
    push('a', { kind: 'record', key: 'own/token' })
    await tick()
    expect(a.mock.calls).toEqual([['OPENAI_API_KEY'], ['own/token']])
    expect(b).not.toHaveBeenCalled()
  })

  it('最后一个监听者撤销时退订；服务不可用时不订阅，可用后补上', async () => {
    const { host, opened, closed } = updatesHost()
    let available = false
    const updates = new CredentialUpdates(host, new PluginEvents(), () => available)
    const stopFirst = updates.listen('a', 'credentials/reference-updated', () => {})
    const stopSecond = updates.listen('a', 'credentials/record-updated', () => {})
    await tick()
    expect(opened).toEqual([])
    available = true
    updates.resume()
    await tick()
    expect(opened).toEqual(['a'])
    stopFirst()
    await tick()
    expect(closed).toEqual([])
    stopSecond()
    await tick()
    expect(closed).toEqual(['a'])
  })
})
