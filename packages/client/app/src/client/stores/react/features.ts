import { createStore } from 'zustand/vanilla'
import type { FeatureCommand, FeatureDefinition, FeatureMarkdownBlock } from '@ftai/plugin-sdk/features'
import { featureCommandKey, validFeatureId } from '@/lib/feature-ids'
import { WORK_MODE } from '@/lib/shell-place'
import { CORE_SLASH_COMMAND_NAMES, isValidSlashCommandName } from '@/lib/slash-command'
import { logger } from '@/lib/logger'

export interface FeatureRegistration {
  readonly serial: number
  readonly feature: FeatureDefinition
  readonly owner: string | undefined
}
export type InstalledCommand = FeatureCommand & { key: `feature:${string}`; registration: FeatureRegistration }

/** 每个客户端插件代际一份表；快照稳定，旧撤销按 registration 对象认，不按可复用的 id 删除。 */
export function createFeatureRegistry() {
  let disposed = false
  let serial = 0
  const store = createStore<{
    registrations: readonly FeatureRegistration[]
    commands: readonly InstalledCommand[]
    markdown: ReadonlyMap<string, FeatureMarkdownBlock<any>>
    revision: number
  }>(() => ({ registrations: [], commands: [], markdown: new Map(), revision: 0 }))
  function publish(registrations: readonly FeatureRegistration[]) {
    const commands = registrations.flatMap(registration => (registration.feature.commands ?? []).map(command => ({ ...command, key: featureCommandKey(registration.feature.id, command.id), registration })))
    const markdown = new Map(registrations.flatMap(({ feature }) => (feature.markdownBlocks ?? []).map(block => [block.lang, block] as const)))
    store.setState({ registrations, commands, markdown, revision: store.getState().revision + 1 })
  }
  return {
    store,
    register(definition: FeatureDefinition, owner?: string) {
      if (disposed) return () => {}
      const current = store.getState()
      if (!validFeatureId(definition.id) || current.registrations.some(({ feature }) => feature.id === definition.id)) {
        logger.error('[react:features] invalid or duplicate feature id; rejected', { id: definition.id })
        return () => {}
      }
      const langs = new Set(current.markdown.keys()), ids = new Set<string>()
      const markdownBlocks = (definition.markdownBlocks ?? []).filter(block => {
        if (!block.lang || langs.has(block.lang)) {
          logger.error('[react:features] markdown language already taken; skipped', { id: definition.id, lang: block.lang }); return false
        }
        langs.add(block.lang); return true
      })
      const commands = (definition.commands ?? []).filter(command => {
        if (!validFeatureId(command.id) || ids.has(command.id)) {
          logger.error('[react:features] invalid or duplicate command id; skipped', { id: definition.id, command: command.id }); return false
        }
        ids.add(command.id); return true
      })
      const slashNames = new Set<string>([...CORE_SLASH_COMMAND_NAMES, ...current.registrations.flatMap(({ feature }) => feature.slashCommands?.map(command => command.name.toLowerCase()) ?? [])])
      const slashCommands = (definition.slashCommands ?? []).filter(command => {
        const name = command.name.toLowerCase()
        if (!validFeatureId(command.id) || !isValidSlashCommandName(command.name) || slashNames.has(name)) {
          logger.error('[react:features] invalid or duplicate slash command; skipped', { id: definition.id, name: command.name }); return false
        }
        slashNames.add(name); return true
      })
      const { mode } = definition
      const modeTaken = !!mode && (!validFeatureId(mode.id) || mode.id === WORK_MODE || current.registrations.some(({ feature }) => feature.mode?.id === mode.id))
      if (modeTaken) logger.error('[react:features] invalid or duplicate mode id; skipped', { id: definition.id, mode: mode.id })
      // 复制集合，外部修改原数组不能绕过冲突检查；延迟取值函数仍由所属插件管理。
      const registration: FeatureRegistration = {
        serial: ++serial, owner,
        feature: {
          ...definition,
          mode: mode && !modeTaken ? { ...mode } : undefined,
          slashCommands: slashCommands.map(command => ({ ...command })),
          commands: commands.map(command => ({ ...command, ...(command.shortcut ? { shortcut: { ...command.shortcut } } : {}) })),
          markdownBlocks: markdownBlocks.map(block => ({ ...block })),
        },
      }
      publish([...current.registrations, registration])
      logger.info('[react:features] registered', { id: definition.id, owner })
      let removed = false
      return () => {
        if (removed || disposed) return
        removed = true
        publish(store.getState().registrations.filter(candidate => candidate !== registration))
        logger.info('[react:features] revoked', { id: definition.id, owner })
      }
    },
    invalidate() { if (!disposed) store.setState({ revision: store.getState().revision + 1 }) },
    dispose() { if (disposed) return; disposed = true; publish([]) },
  }
}
export type FeatureRegistry = ReturnType<typeof createFeatureRegistry>
