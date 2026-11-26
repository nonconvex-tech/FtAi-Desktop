import { Context } from 'cordis'
import type { AgentPresetRegistry } from '@ftai/plugin-host-api'
import { describe, expect, it, vi } from 'vitest'
import { presetOf } from '../src/preset-scope.ts'
import { agentPresetsService } from '../src/presets.ts'
import type { HostPort, RegisteredOnHost } from '../src/services.ts'

const roster = {
  defaultId: 'ftai',
  presets: [
    { id: 'ftai', isDefault: true, builtin: true },
    { id: 'role', name: 'Role', order: 1, isDefault: false, builtin: false, plugin: 'consumer' },
  ],
}

function fakeHost() {
  const calls: { method: string; args: unknown[]; plugin: string | undefined }[] = []
  const registered: { args: unknown[]; disposed: boolean }[] = []
  const host: HostPort = {
    async call(service, method, args, plugin) {
      calls.push({ method: `${service}.${method}`, args, plugin })
      if (method === 'list') return roster
      if (method === 'presetOf') return args[0] === 'a1' ? 'role' : null
      if (method === 'select') return args[1]
      throw new Error(`unexpected ${method}`)
    },
    register(service, method, args) {
      const entry = { args, disposed: false }
      registered.push(entry)
      const dispose = () => { entry.disposed = true }
      return Object.assign(dispose, { ready: (args[0] as { id: string }).id === 'taken' ? Promise.reject(Object.assign(new Error('taken'), { code: 'agent-preset/invalid' })) : Promise.resolve() }) as RegisteredOnHost
    },
    stream: () => (async function* () {})(),
    pluginOf: (ctx: Context) => ctx.fiber.name,
  }
  return { host, calls, registered }
}

/** 假的 `agent.ctx`：agentOf 按这张表认。 */
const agents = new WeakMap<object, string>()
function agentContext(id: string): Context {
  const ctx = {} as Context
  agents.set(ctx, id)
  return ctx
}

async function consume(host: HostPort, use: (presets: AgentPresetRegistry, ctx: Context) => Promise<void>): Promise<void> {
  const root = new Context()
  await root.plugin(agentPresetsService(host, { agentOf: (ctx) => agents.get(ctx) }))
  let failure: unknown
  await root.plugin({
    name: 'consumer',
    inject: ['agentPresets'],
    async apply(ctx: Context) {
      await use((ctx as unknown as { agentPresets: AgentPresetRegistry }).agentPresets, ctx).catch((error: unknown) => { failure = error })
    },
  })
  if (failure !== undefined) throw failure
}

describe('ctx.agentPresets', () => {
  it('reads the roster in the 0.12 shapes', async () => {
    const { host } = fakeHost()
    await consume(host, async (presets) => {
      expect(await presets.defaultId).toBe('ftai')
      expect(await presets.list()).toEqual([{ id: 'ftai' }, { id: 'role', name: 'Role', order: 1 }])
      expect(await presets.resolve('role')).toEqual({ id: 'role', name: 'Role', order: 1 })
      await expect(presets.resolve('missing')).rejects.toMatchObject({ code: 'agent-preset/not-found' })
      expect(await presets.presetForSession({ id: 'a1' })).toBe('role')
      expect(await presets.composedPreset(agentContext('a1'))).toBe('role')
    })
  })

  it('registers the definition without plugins and applies the plugins inside the preset scope', async () => {
    const { host, registered } = fakeHost()
    const seen: (string | undefined)[] = []
    await consume(host, async (presets) => {
      const dispose = await presets.register({
        id: 'role',
        persona: 'You are the role.',
        plugins: [(ctx: Context) => { seen.push(presetOf(ctx)) }, [(ctx: Context, config: { n: number }) => { seen.push(`${presetOf(ctx)}:${config.n}`) }, { n: 2 }]],
      })
      expect(registered[0]!.args).toEqual([{ id: 'role', persona: 'You are the role.' }])
      await vi.waitFor(() => { expect(seen).toEqual(['role', 'role:2']) })
      await dispose()
      expect(registered[0]!.disposed).toBe(true)
      await expect(presets.register({ id: 'taken' })).rejects.toMatchObject({ code: 'agent-preset/invalid' })
      expect(registered[1]!.disposed).toBe(true)
      await expect(presets.register({ id: 'rows', plugins: [{ name: '@deepseek-ai/dsh-persona', config: {} } as never] })).rejects.toThrow(TypeError)
    })
  })

  it('selects a preset for an agent context or handle', async () => {
    const { host, calls } = fakeHost()
    await consume(host, async (presets, ctx) => {
      expect(await presets.mount(agentContext('a2'), 'role')).toEqual({ id: 'role', name: 'Role', order: 1 })
      expect(await presets.select({ id: 'a3' }, 'ftai')).toBe('ftai')
      await expect(presets.mount(ctx)).rejects.toThrow(TypeError)
    })
    expect(calls.filter((call) => call.method === 'agentPresets.select').map((call) => call.args)).toEqual([['a2', 'role'], ['a3', 'ftai']])
  })
})
