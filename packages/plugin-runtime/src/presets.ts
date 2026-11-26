/**
 * `ctx.agentPresets`（接口在 `@ftai/plugin-host-api` 的 presets.ts）在插件进程里的实现：名册、选定与锁定都在宿主（服务 `agentPresets`），
 * 这里按 0.12 的写法包一层，并把定义里的 `plugins` apply 在一个标了预设 id 的作用域里（preset-scope.ts）：它们交给宿主的注册与监听
 * 带上这个 id，只对这个预设的会话生效。
 *
 * 方法写在原型上：cordis 经服务访问时 `this.ctx` 是调用者的上下文，调用据此记在调用方插件名下（同 services.ts）。
 * @module
 */
import { Service, type Context } from 'cordis'
import type {
  AgentPreset, AgentPresetRegistry, AgentPresetRoster, PresetDefinition, PresetPlugin, PresetSubject,
} from '@ftai/plugin-host-api'
import { presetDuringSetup } from './agents.js'
import { markPreset } from './preset-scope.js'
import type { HostPort } from './services.js'

type ServiceClass = new (ctx: Context) => Service

/** runner 给这里的访问。 */
export interface PresetsPort {
  /** 调用者是 `agent.ctx` 时给出 agent id。 */
  agentOf(ctx: Context): string | undefined
}

function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

function presetOf(row: AgentPresetRoster['presets'][number]): AgentPreset {
  return {
    id: row.id,
    ...(row.name === undefined ? {} : { name: row.name }),
    ...(row.description === undefined ? {} : { description: row.description }),
    ...(row.order === undefined ? {} : { order: row.order }),
  }
}

/** dsh 的插件行（`{ name: '@scope/pkg', config }`）：FtAi 不按名字装插件，要 fork 里改写（对照表）。 */
function isDshRow(entry: unknown): boolean {
  return typeof entry === 'object' && entry !== null && !Array.isArray(entry)
    && typeof (entry as { name?: unknown }).name === 'string' && typeof (entry as { apply?: unknown }).apply !== 'function'
}

function pluginEntries(definition: PresetDefinition): readonly (readonly [unknown, unknown])[] {
  return (definition.plugins ?? []).map((entry: PresetPlugin, index) => {
    if (isDshRow(entry)) {
      throw new TypeError(`agent preset ${definition.id}: plugins[${index}] is a dsh plugin row; FtAi takes the persona and tools in the definition, and imported plugins in plugins`)
    }
    return Array.isArray(entry) ? [entry[0], entry[1]] as const : [entry, undefined] as const
  })
}

export function agentPresetsService(host: HostPort, port: PresetsPort): ServiceClass {
  return class AgentPresets extends Service implements AgentPresetRegistry {
    constructor(ctx: Context) {
      super(ctx, 'agentPresets')
    }

    private call<T>(method: string, args: unknown[]): Promise<T> {
      return host.call('agentPresets', method, args, host.pluginOf(this.ctx)) as Promise<T>
    }

    private agentIdOf(ctx: Context, method: string): string {
      const agent = port.agentOf(ctx)
      if (agent === undefined) throw new TypeError(`agentPresets.${method} takes an agent's ctx (agent.ctx)`)
      return agent
    }

    get defaultId(): Promise<string> {
      return this.call<AgentPresetRoster>('list', []).then((roster) => roster.defaultId)
    }

    async list(): Promise<AgentPreset[]> {
      return (await this.call<AgentPresetRoster>('list', [])).presets.map(presetOf)
    }

    async remoteExportList(): Promise<AgentPresetRoster> {
      return await this.call<AgentPresetRoster>('list', [])
    }

    async resolve(id?: string): Promise<AgentPreset> {
      const roster = await this.call<AgentPresetRoster>('list', [])
      const wanted = id ?? roster.defaultId
      const row = roster.presets.find((item) => item.id === wanted)
      if (row === undefined) throw coded('agent-preset/not-found', `agent preset "${wanted}" is not available`)
      return presetOf(row)
    }

    async register(definition: PresetDefinition): Promise<() => Promise<void>> {
      const entries = pluginEntries(definition)
      const { plugins: _plugins, ...wire } = definition
      const plugin = host.pluginOf(this.ctx)
      // 宿主先收下预设，预设的插件再挂上去：它们的注册带着预设 id，宿主据此只在这个预设的会话上生效
      const registration = host.register('agentPresets', 'register', [wire], plugin, undefined)
      const unregister = this.ctx.effect(() => registration, `agentPresets.register(${definition.id})`)
      try {
        await registration.ready
      } catch (error) {
        unregister()
        throw error
      }
      const fiber = entries.length === 0 ? undefined : this.ctx.plugin({
        name: `agent-preset:${definition.id}`,
        apply(ctx: Context) {
          markPreset(ctx, definition.id)
          for (const [child, config] of entries) ctx.plugin(child as never, config as never)
        },
      })
      if (fiber !== undefined) await fiber
      return async () => {
        await fiber?.dispose()
        unregister()
      }
    }

    async mount(ctx: Context, id?: string): Promise<AgentPreset> {
      const agent = this.agentIdOf(ctx, 'mount')
      const preset = await this.resolve(id)
      // `agents.create` 的 setup 里：会话还没建，随建会话一起交给宿主；已经建了的经宿主换（开始过一轮的拒绝）
      if (!presetDuringSetup(agent, preset.id)) await this.call<string>('select', [agent, preset.id])
      return preset
    }

    async recompose(ctx: Context, id: string): Promise<AgentPreset> {
      return await this.mount(ctx, id)
    }

    async composeFrom(_ctx: Context, parent: Context): Promise<string | undefined> {
      return await this.composedPreset(parent)
    }

    async composedPreset(ctx: Context): Promise<string | undefined> {
      const agent = port.agentOf(ctx)
      if (agent === undefined) return undefined
      return (await this.call<string | null>('presetOf', [agent])) ?? undefined
    }

    async presetForSession(session: PresetSubject): Promise<string | null> {
      return await this.call<string | null>('presetOf', [session.id])
    }

    async select(agent: PresetSubject, agentPreset: string): Promise<string> {
      return await this.call<string>('select', [agent.id, agentPreset])
    }
  }
}
