import { Context } from 'cordis'
import type { CredentialProvider } from '@ftai/plugin-host-api'
import { describe, expect, it } from 'vitest'
import { credentialsService } from '../src/credentials.ts'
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
