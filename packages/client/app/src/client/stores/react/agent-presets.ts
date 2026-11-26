import { createStore } from 'zustand/vanilla'
import { BUILTIN_PRESET, type AgentPresetRoster, type AgentPresetRow, type AgentPresetsService } from '@/services/agent-presets.service'
import type { NoticeController } from './notices'
import { logger } from '@/lib/logger'

/**
 * Agent 预设在界面的投影：应用启动后一直跟随宿主的名册（插件启用、停用时预设随之
 * 出现、消失）。新对话的输入框旁在有两个以上预设时给出选择，设置里可以改默认预设；会话用的预设不在了时输入框提示、不能发送。
 */
export function createAgentPresets(
  service: AgentPresetsService,
  notices: NoticeController,
  t: (key: string, params?: Record<string, unknown>) => string,
) {
  const store = createStore(() => ({
    /** 还没读到时为 null：界面当作只有内置预设，不出选择，也不提示预设不在。 */
    roster: null as AgentPresetRoster | null,
    /** 这次启动以来见过的预设名字（id → 名字）：预设不在了（插件停用）时提示里仍写名字，没见过的写 id。 */
    names: {} as Readonly<Record<string, string>>,
    busy: false,
  }))
  let stop: (() => void) | undefined
  let disposed = false

  return {
    store,
    connect() {
      if (disposed || stop) return
      stop = service.watch((roster) => {
        if (disposed) return
        const names = { ...store.getState().names }
        for (const row of roster.presets) if (!row.builtin && row.name !== undefined) names[row.id] = row.name
        store.setState({ roster, names })
      })
    },
    /** 改默认预设；名册随宿主的推送更新。 */
    async setDefault(agentPreset: string): Promise<boolean> {
      if (disposed || store.getState().busy) return false
      store.setState({ busy: true })
      try {
        await service.setDefault(agentPreset)
        return true
      } catch (error) {
        logger.warn('[react:agent-presets] set default failed', error)
        if (!disposed) notices.showNotice('error', t('shell.preferenceSaveFailed'))
        return false
      } finally {
        if (!disposed) store.setState({ busy: false })
      }
    },
    dispose() {
      disposed = true
      stop?.()
      stop = undefined
    },
  }
}

export type ReactAgentPresets = ReturnType<typeof createAgentPresets>

/** 没有预设服务（测试、只有界面的环境）时用的空名册：当作只有内置预设。 */
export const noAgentPresets = createStore(() => ({ roster: null as AgentPresetRoster | null, names: {} as Readonly<Record<string, string>>, busy: false }))

/** 预设显示的名字：内置的按语言给，插件的用它注册时给的名字，没给时用 id。 */
export function presetName(row: Pick<AgentPresetRow, 'id' | 'name' | 'builtin'>, t: (key: string) => string): string {
  return row.builtin ? t('chat.composer.agentPreset.builtinName') : row.name ?? row.id
}

/** 预设的一句话说明：内置的按语言给，插件的没给时没有。 */
export function presetDescription(row: Pick<AgentPresetRow, 'description' | 'builtin'>, t: (key: string) => string): string | undefined {
  return row.builtin ? t('chat.composer.agentPreset.builtinDescription') : row.description
}

/** 名册里有可选的（两个以上）时才给出选择。 */
export function presetsSelectable(roster: AgentPresetRoster | null): roster is AgentPresetRoster {
  return roster !== null && roster.presets.length > 1
}

/** 这个会话用的预设不在名册里（注册它的插件停用、卸载了）：名册还没读到、内置的、没记预设的都不算。 */
export function presetMissing(roster: AgentPresetRoster | null, preset: string | undefined): boolean {
  return roster !== null && preset !== undefined && preset !== BUILTIN_PRESET && !roster.presets.some((row) => row.id === preset)
}
