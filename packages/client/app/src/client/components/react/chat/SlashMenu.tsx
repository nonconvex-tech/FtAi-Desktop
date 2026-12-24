import { useEffect, type RefObject } from 'react'
import { useStore } from 'zustand'
import { IconArrowsDiagonalMinimize2, IconPlug, IconSparkles, IconTarget, IconTool } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { Suggestion, Suggestions, SuggestionTrigger } from '@/composables/react/useSuggestions'
import { logger } from '@/lib/logger'
import { serializeSkillEditorToken } from '@/lib/markdown-links'
import { resolveModelSelection, selectedOrchestrator } from '@/lib/model-selection'
import { onRemoteDevice } from '@/lib/session-location'
import { skillDisplayDescription, skillDisplayName, skillScopeKey } from '@/lib/skill-presentation'
import { hostCommandAllowed } from '@/lib/slash-command'
import { resolveSessionWorkspace } from '@/lib/workspace'
import { modelsOn } from '@/stores/react/workspace'
import type { Session } from '@/types'
import { Badge } from '../ui/Badge'
import { useChatFeatures } from './context'
import { SuggestionIcon, SuggestionMenu, SuggestionStatus } from './SuggestionMenu'

interface SlashMenuProps {
  suggestions: Suggestions
  trigger: SuggestionTrigger
  anchor: RefObject<HTMLElement>
  session: Session
  cwd: string
  showMcp(): void
}

/** `/` 菜单：内置命令、功能插件与宿主插件的命令、Skill。是否真能执行仍由发送层判定。 */
export function SlashMenu({ suggestions, trigger, anchor, session, cwd, showMcp }: SlashMenuProps) {
  const { composer, workspace, chat, sending, hostCommands } = useApplication(), { registry } = useChatFeatures(), { t } = useCoreMessages()
  const busy = useStore(chat.store, (state) => state.sessions.get(session.id)?.running ?? false)
  const catalog = useStore(composer.store, (state) => state.skills.get(session.id))
  const hosted = useStore(hostCommands.store, (state) => state.sessions.get(session.id))
  const registrations = useStore(registry.store, (state) => state.registrations)
  // /init 只对项目工作区有意义；cwd 与是否项目工作区出自同一次解析，不另凭 projectId 判断。
  const projectWorkspace = useStore(workspace.store, (state) => resolveSessionWorkspace(session, [...state.projects]).isProjectWorkspace)
  // 这个会话选着 Orchestrator 项（新对话还没记下选择时按全局的选择算）。
  const orchestrator = useStore(workspace.store, (state) => {
    const current = state.sessions.get(session.id), { models, selection } = modelsOn(state, current?.device)
    return !!selectedOrchestrator(models.providers, resolveModelSelection(models.providers, { providerName: current?.selectedProviderName, model: current?.selectedModel }, selection))
  })
  // 本机的 Skill 在远程设备上不存在，不列出，免得用户以为用上了
  const skillsUsable = !busy && !onRemoteDevice(session)
  useEffect(() => {
    if (skillsUsable) void composer.loadSkills(session.id, cwd)
  }, [composer, session.id, cwd, skillsUsable])

  const { start, end, text } = trigger, query = trigger.query.toLowerCase()
  const matches = (...fields: string[]) => fields.join(' ').toLowerCase().includes(query)
  const sideChat = session.ephemeralKind === 'sideChat'

  // 运行中只列标了 whileBusy 的命令（原位打开的 /mcp、按排队偏好提交的 /init），不列置灰条目。
  const commands = [
    {
      id: 'goal', icon: IconTarget, title: 'chat.composer.goalCommandTitle', description: 'chat.composer.goalCommandDescription', keywords: ['target', 'objective'],
      // 侧聊没有目标；Orchestrator 会话自己按轮接着跑，宿主不接受 Goal
      listed: !sideChat && !orchestrator,
      insert: '', run: () => composer.setGoal(session.id, true),
    },
    {
      id: 'compact', icon: IconArrowsDiagonalMinimize2, title: 'chat.composer.compactTitle', description: 'chat.composer.compactDescription', keywords: ['context', 'compress'],
      insert: '', run: () => { void sending.compact(session.id) },
    },
    {
      id: 'mcp', icon: IconPlug, title: 'chat.composer.mcpTitle', description: 'chat.composer.mcpDescription', keywords: ['server', 'tool', 'auth', 'status'],
      whileBusy: true, insert: '', run: showMcp,
    },
    {
      id: 'init', icon: IconTool, title: 'chat.composer.initTitle', description: 'chat.composer.initDescription', keywords: ['agents', 'claude', 'codex', 'readme', 'project'],
      whileBusy: true,
      // 只有整份草稿就是它时才列：夹在一句话里选它，发出去的是原样的「/init」而不是初始化说明
      listed: projectWorkspace && text.trim() === `/${trigger.query}`,
      // 命令文字落成 /init 后走同一发送编排，发送层把它展开为当前语言的初始化提示词
      insert: '/init', run: () => { void composer.requestSubmit(session.id) },
    },
  ]
    .filter((command) => command.listed !== false && (!busy || command.whileBusy))
    .map(({ title, description, ...command }) => ({ ...command, title: t(title), description: t(description) }))
    .filter((command) => command.id.startsWith(query) || matches(command.title, command.description, ...command.keywords))
    .map(({ id, icon, title, description, insert, run }): Suggestion => ({ id, leading: <SuggestionIcon icon={icon} />, label: title, description, insert, run }))

  const featureCommands = registrations.flatMap((registration) =>
    (registration.feature.slashCommands ?? []).flatMap((command): Suggestion[] => {
      const { feature } = registration
      try {
        const label = command.title(), description = command.description()
        if ((busy && !command.whileBusy) || !command.available({ sessionId: session.id, isNew: !!session.pending, isSideChat: sideChat })) return []
        if (!matches(command.name, label, description, ...(command.keywords ?? []))) return []
        return [{
          id: `feature:${feature.id}:${command.id}`, leading: <SuggestionIcon icon={IconTool} />, label, description,
          run: () => {
            // 菜单开着时插件被停用，这条命令就不再有效
            if (registry.store.getState().registrations.includes(registration))
              void sending.executeCommand(session.id, command.name, { start, end, text: text.slice(start, end) })
          },
        }]
      } catch (error) {
        logger.warn('[react:features] slash command unavailable', { id: feature.id, name: command.name, error })
        return []
      }
    }),
  )

  // 宿主命令表（TS 插件注册的）：整行是一条命令，所以只在草稿开头列出；运行中不列。带输入提示的先把命令名填进输入框，等用户写完提交。
  const featureNames = registrations.flatMap(({ feature }) => feature.slashCommands?.map((command) => command.name) ?? [])
  const rest = text.slice(end)
  const hostItems = busy || text.slice(0, start).trim() ? [] : (hosted ?? [])
    .filter((command) => hostCommandAllowed(command.name, featureNames) && matches(command.name, command.description))
    .map((command): Suggestion => ({
      id: `host:${command.name}`, leading: <SuggestionIcon icon={IconTool} />, label: `/${command.name}`,
      description: command.input ? `${command.description} · ${command.input.hint}` : command.description,
      ...(command.input && !rest.trim()
        ? { insert: `/${command.name} ` }
        : { run: () => { void sending.executeHostCommand(session.id, `/${command.name}${rest}`, text) } }),
    }))

  const skills = !skillsUsable || catalog?.cwd !== cwd ? [] : catalog.items
    .filter((skill) => skill.enabled && skill.path)
    .map((skill) => ({ skill, label: skillDisplayName(skill, t), description: skillDisplayDescription(skill, t) }))
    .filter(({ skill, label, description }) => matches(skill.configName || skill.name, label, description, skill.scope ?? '', 'skill'))
    .sort((a, b) => Number(b.skill.scope === 'repo') - Number(a.skill.scope === 'repo') || a.label.localeCompare(b.label))
    .map(({ skill, label, description }): Suggestion => ({
      id: skill.path!, leading: <SuggestionIcon icon={IconSparkles} />, label, description,
      trailing: <Badge>{t(skillScopeKey(skill.scope))}</Badge>,
      group: t('chat.composer.skills'),
      insert: `${serializeSkillEditorToken(label, skill.path!)} `,
    }))

  const items = [...commands, ...featureCommands, ...hostItems, ...skills]
  return (
    <SuggestionMenu suggestions={suggestions} query={trigger.query} anchor={anchor} label={t('chat.composer.slashMenu')} items={items}>
      {!items.length && (
        <SuggestionStatus>
          {t(catalog?.loading ? 'chat.composer.loadingSkills' : catalog?.failed ? 'chat.composer.skillsUnavailable' : 'chat.composer.noMatchingCommandsOrSkills')}
        </SuggestionStatus>
      )}
    </SuggestionMenu>
  )
}
