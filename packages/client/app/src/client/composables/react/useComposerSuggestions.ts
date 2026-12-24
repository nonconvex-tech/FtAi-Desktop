import { logger } from '@/lib/logger'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useStore } from 'zustand'
import type { Session } from '@/types'
import type { AppLocale } from '@/i18n/locale'
import type { PackEntry } from '@/services/plugin.service'
import type {
  DataSourceCatalog,
  DataSourceEnablement,
  DataSourceSummary,
} from '@/services/data-sources.service'
import type { ComposerEditor } from '@/lib/composer-editor'
import {
  parseMarkdownEditorTokens,
  serializeDataMentionToken,
  serializeSessionMention,
} from '@/lib/markdown-links'
import {
  serializeWorkspaceMention,
  workspaceMentionLabel,
  type WorkspaceMention,
} from '@/lib/workspace-mentions'
import {
  skillDisplayName,
  skillDisplayDescription,
} from '@/lib/skill-presentation'
import { hostCommandAllowed } from '@/lib/slash-command'
import { onRemoteDevice } from '@/lib/session-location'
import { resolveSessionWorkspace } from '@/lib/workspace'
import { modelsOn } from '@/stores/react/workspace'
import { dataMentions, sourceSelection } from '@/stores/react/composer-data'
import { resolveModelSelection, selectedOrchestrator } from '@/lib/model-selection'
import { useApplication } from './useApplication'
import { useCoreMessages } from './useCoreMessages'

export interface SuggestionItem {
  id: string
  label: string
  description: string
  group: string
  kind:
    | 'command'
    | 'skill'
    | 'pack'
    | 'source'
    | 'category'
    | 'item'
    | 'session'
    | 'path'
  path?: string
  /** 文件候选是否为目录，决定图标。 */
  directory?: boolean
  /** Skill 的范围（repo / pack / 其他），行尾显示范围胶囊。 */
  scope?: string
  /** 能力包 id，行尾以等宽 `@id` 显示。 */
  badge?: string
  /** 标题按查询词标出命中片段（数据与会话候选）。 */
  highlight?: boolean
  apply: () => void
}
interface Context {
  kind: 'slash' | 'mention'
  start: number
  end: number
  query: string
  text: string
}
const EMPTY_ITEMS: SuggestionItem[] = []
const EMPTY_PACKS: readonly PackEntry[] = []
const EMPTY_SOURCES: readonly DataSourceSummary[] = []
const EMPTY_ENABLEMENT: Record<string, DataSourceEnablement> = {}
const EMPTY_CATALOGS: Record<string, DataSourceCatalog> = {}
const EMPTY_SESSIONS: ReadonlyMap<string, Session> = new Map()

/** 菜单范围保存原文本，异步候选到齐后也只替换仍相同的 token；切换会话即撤销搜索和候选。 */
export function useComposerSuggestions(
  session: Session,
  cwd: string,
  editor: ComposerEditor,
  suppressed: boolean,
  showMcp: () => void,
  features: import('@/stores/react/feature-host').FeatureHost,
) {
  const { composer, workspace, identity, chat, sending, foundation, hostCommands, isSessionVisible } = useApplication(),
    { t, locale } = useCoreMessages()
  const [context, setContext] = useState<Context | null>(null),
    [selected, setSelected] = useState(0)
  const [paths, setPaths] = useState<WorkspaceMention[]>([]),
    [pathStatus, setPathStatus] = useState<'idle' | 'loading' | 'failed'>(
      'idle',
    )
  const lookup = useMemo(() => composer.createPathLookup(), [composer])
  const open = !!context && !suppressed
  const slashOpen = open && context?.kind === 'slash'
  const mentionOpen = open && context?.kind === 'mention'
  // 远程会话（lib/session-location.ts）：本机的 Skill、能力包、数据源在那台设备上不存在，不列出，免得用户以为用上了
  const remote = onRemoteDevice(session)
  // 联想关闭时全部返回稳定常量，避免普通打字、后台会话更新或目录刷新触发 Composer 重渲染。
  const skills = useStore(composer.store, (value) => (slashOpen ? value.skills.get(session.id) : undefined))
  const packs = useStore(composer.store, (value) => (mentionOpen && !remote ? value.packs : EMPTY_PACKS))
  const sources = useStore(composer.store, (value) => (mentionOpen && !remote ? value.sources : EMPTY_SOURCES))
  const enablement = useStore(composer.store, (value) => (mentionOpen && !remote ? value.enablement : EMPTY_ENABLEMENT))
  const catalogs = useStore(composer.store, (value) => (mentionOpen && !remote ? value.catalogs : EMPTY_CATALOGS))
  const pluginsLoading = useStore(composer.store, (value) => (mentionOpen ? value.loading : false))
  const mentionText = useStore(workspace.drafts.store, (value) =>
    mentionOpen ? value.drafts.get(session.id)?.draft ?? '' : '',
  )
  const sessions = useStore(workspace.store, (value) => (mentionOpen ? value.sessions : EMPTY_SESSIONS))
  // /init 只对项目工作区有意义；cwd 与是否项目工作区出自同一次解析，不另凭 projectId 判断。
  const projectWorkspace = useStore(workspace.store, (value) =>
    slashOpen ? resolveSessionWorkspace(session, [...value.projects]).isProjectWorkspace : false,
  )
  // 这个会话选着 Orchestrator 项（新对话还没记下选择时按全局的选择算）。
  const orchestrator = useStore(workspace.store, (value) => {
    if (!slashOpen) return false
    const current = value.sessions.get(session.id), { models, selection } = modelsOn(value, current?.device)
    return !!selectedOrchestrator(models.providers, resolveModelSelection(models.providers, { providerName: current?.selectedProviderName, model: current?.selectedModel }, selection))
  })
  const internal = useStore(identity, (value) =>
    mentionOpen && !remote ? value.account?.internal === true : false,
  )
  const busy = useStore(chat.store, (value) =>
    slashOpen ? value.sessions.get(session.id)?.running ?? false : false,
  )
  const hosted = useStore(hostCommands.store, (value) =>
    slashOpen ? value.sessions.get(session.id) : undefined,
  )
  const featureRevision = useStore(features.registry.store, (value) =>
    slashOpen ? value.revision : -1,
  )
  useEffect(() => {
    composer.activate(session.id)
    if (!remote) void composer.loadSkills(session.id, cwd)
    return () => lookup.cancel()
  }, [composer, session.id, cwd, lookup, remote])
  useEffect(() => {
    void hostCommands.load(session.id)
  }, [hostCommands, session.id])
  useEffect(() => {
    if (slashOpen && !busy && !remote)
      void composer.loadSkills(session.id, cwd)
  }, [slashOpen, busy, session.id, cwd, composer, remote])
  useEffect(() => {
    setPaths([])
    setPathStatus('idle')
    if (!mentionOpen || !cwd) {
      lookup.cancel()
      return
    }
    let stale = false
    setPathStatus('loading')
    const timer = setTimeout(
      () => {
        void lookup
          .search(cwd, context.query)
          .then((entries) => {
            if (!stale && entries) {
              setPaths(entries)
              setPathStatus('idle')
            }
          })
          .catch(() => {
            if (!stale) setPathStatus('failed')
          })
      },
      context.query && !context.query.endsWith('/') ? 150 : 0,
    )
    return () => {
      stale = true
      clearTimeout(timer)
      lookup.cancel()
    }
  }, [mentionOpen, context?.query, cwd, lookup])
  useEffect(() => {
    if (!mentionOpen || remote) return
    for (const source of sources)
      if (
        (internal || source.visibility !== 'internal') &&
        sourceSelection(source, enablement)
      )
        void composer.ensureDataCatalog(source.id)
  }, [mentionOpen, sources, enablement, composer, internal, remote])
  useEffect(() => {
    setContext(null)
    setSelected(0)
  }, [session.id, cwd, suppressed])
  const close = useCallback(() => {
    setContext(null)
    setSelected(0)
  }, [])
  function sync() {
    if (suppressed) {
      close()
      return
    }
    const selection = editor.editorSelection(),
      text = workspace.drafts.get(session.id).draft ?? ''
    if (!selection || selection.start !== selection.end) {
      close()
      return
    }
    const before = text.slice(0, selection.start),
      slash = before
        .slice(before.lastIndexOf('\n') + 1)
        .match(/(?:^|\s|\))(\/[^\s]*)$/),
      mention = before.match(/(?:^|\s|\))@([^\s@]*)$/u)
    let next: Context | null = null
    if (slash)
      next = {
        kind: 'slash',
        start: selection.start - slash[1].length,
        end: selection.end,
        query: slash[1].slice(1),
        text,
      }
    else if (mention)
      next = {
        kind: 'mention',
        start: selection.start - mention[1].length - 1,
        end: selection.end,
        query: mention[1],
        text,
      }
    setContext((previous) =>
      previous?.kind === next?.kind &&
      previous?.query === next?.query &&
      previous?.text === next?.text &&
      previous?.start === next?.start
        ? previous
        : next,
    )
    if (context?.query !== next?.query || context?.kind !== next?.kind)
      setSelected(0)
  }
  // 菜单打开后会话被切走或草稿被改写，菜单里的选项就过期了：所有 apply 只认这一份校验。
  const currentContext = useCallback(
    () =>
      context && isSessionVisible(session.id) && workspace.drafts.get(session.id).draft === context.text
        ? context
        : null,
    [context, isSessionVisible, session.id, workspace],
  )
  const replace = useCallback((replacement: string) => {
    const current = currentContext()
    if (!current) {
      close()
      return false
    }
    composer.setText(
      session.id,
      current.text.slice(0, current.start) +
        replacement +
        current.text.slice(current.end),
    )
    close()
    editor.focusEditorAt(current.start + replacement.length)
    return true
  }, [currentContext, session.id, close, composer, editor])
  const items = useMemo<SuggestionItem[]>(() => {
    if (!open || !context) return EMPTY_ITEMS
    const nextItems: SuggestionItem[] = []
    if (context.kind === 'slash') {
      const featureRegistrations = featureRevision >= 0 ? features.registry.store.getState().registrations : []
      // 运行中只列标了 whileBusy 的命令（原位打开的 /mcp、按排队偏好提交的 /init），
      // 不列置灰条目；侧聊没有目标，Orchestrator 会话也没有（它自己按轮接着跑，宿主不接受 Goal），/init 只在项目工作区出现。
      // 是否真能执行仍由发送层判定。
      const commands = [
        ...(session.ephemeralKind !== 'sideChat' && !orchestrator
          ? [{
              name: 'goal',
              title: 'chat.composer.goalCommandTitle',
              description: 'chat.composer.goalCommandDescription',
              keywords: ['target', 'objective'],
              whileBusy: false,
              run: () => {
                if (replace('')) composer.setGoal(session.id, true)
              },
            }]
          : []),
        {
          name: 'compact',
          title: 'chat.composer.compactTitle',
          description: 'chat.composer.compactDescription',
          keywords: ['context', 'compress'],
          whileBusy: false,
          run: () => { if (replace('')) void sending.compact(session.id) },
        },
        {
          name: 'mcp',
          title: 'chat.composer.mcpTitle',
          description: 'chat.composer.mcpDescription',
          keywords: ['server', 'tool', 'auth', 'status'],
          whileBusy: true,
          run: () => {
            if (replace('')) showMcp()
          },
        },
        // 只有整份草稿就是它时才列：夹在一句话里选它，发出去的是原样的「/init」而不是初始化说明
        ...(projectWorkspace && context.text.trim() === `/${context.query}`
          ? [{
              name: 'init',
              title: 'chat.composer.initTitle',
              description: 'chat.composer.initDescription',
              keywords: ['agents', 'claude', 'codex', 'readme', 'project'],
              whileBusy: true,
              // 命令文字落成 /init 后走同一发送编排，发送层把它展开为当前语言的初始化提示词。
              run: () => {
                if (replace('/init')) void composer.requestSubmit(session.id)
              },
            }]
          : []),
      ].filter((command) => !busy || command.whileBusy)
      const query = context.query.toLowerCase()
      const matches = (...fields: string[]) => fields.join(' ').toLowerCase().includes(query)
      for (const command of commands) {
        const title = t(command.title), description = t(command.description)
        if (command.name.startsWith(query) || matches(title, description, ...command.keywords))
          nextItems.push({
            id: command.name,
            kind: 'command',
            label: title,
            description,
            group: '',
            apply: command.run,
          })
      }
      for (const registration of featureRegistrations) for (const command of registration.feature.slashCommands ?? []) {
        const target = { sessionId: session.id, isNew: !!session.pending, isSideChat: session.ephemeralKind === 'sideChat' }
        try {
          if ((!command.whileBusy && busy) || !command.available(target) || (query && !matches(command.name, command.title(), command.description(), ...(command.keywords ?? [])))) continue
          nextItems.push({ id: `feature:${registration.feature.id}:${command.id}`, kind: 'command', label: command.title(), description: command.description(), group: '', apply() {
            const current = currentContext()
            if (!current || !features.registry.store.getState().registrations.includes(registration)) return close()
            close()
            void sending.executeCommand(session.id, command.name, { start: current.start, end: current.end, text: current.text.slice(current.start, current.end) })
          } })
        } catch (error) { logger.warn('[react:features] slash command unavailable', { id: registration.feature.id, name: command.name, error }) }
      }
      // 宿主命令表（TS 插件注册的）：整行是一条命令，所以只在草稿开头列出；运行中不列。带输入提示的先把命令名填进输入框，等用户写完提交。
      if (!busy && !context.text.slice(0, context.start).trim()) {
        const featureNames = featureRegistrations.flatMap(({ feature }) => feature.slashCommands?.map((command) => command.name) ?? [])
        for (const command of hosted ?? []) {
          if (!hostCommandAllowed(command.name, featureNames) || (query && !matches(command.name, command.description))) continue
          nextItems.push({
            id: `host:${command.name}`,
            kind: 'command',
            label: `/${command.name}`,
            description: command.input ? `${command.description} · ${command.input.hint}` : command.description,
            group: '',
            apply() {
              const current = currentContext()
              if (!current) return close()
              const rest = current.text.slice(current.end)
              if (command.input && !rest.trim()) {
                replace(`/${command.name} `)
                return
              }
              close()
              void sending.executeHostCommand(session.id, `/${command.name}${rest}`, current.text)
            },
          })
        }
      }
      if (!busy && !remote && skills?.cwd === cwd)
        for (const skill of [...skills.items]
          .filter((skill) => skill.enabled && skill.path)
          .sort(
            (a, b) =>
              Number(b.scope === 'repo') - Number(a.scope === 'repo') ||
              skillDisplayName(a, t).localeCompare(skillDisplayName(b, t)),
          )) {
          const name = skill.configName || skill.name,
            display = skillDisplayName(skill, t),
            description = skillDisplayDescription(skill, t)
          if (
            query &&
            !`${name} ${display} ${description} ${skill.scope} skill`
              .toLowerCase()
              .includes(query)
          )
            continue
          nextItems.push({
            id: skill.path!,
            kind: 'skill',
            label: display,
            description,
            scope: skill.scope,
            group: t('chat.composer.skills'),
            apply: () => {
              const current = currentContext()
              if (!current) return close()
              const caret = composer.addSkill(
                session.id,
                skill,
                current.start,
                current.end,
              )
              close()
              if (caret !== null) editor.focusEditorAt(caret)
            },
          })
        }
    } else {
      const query = context.query.toLowerCase()
      for (const pack of remote ? [] : packMentions(packs, query, t, locale()))
        nextItems.push({
          ...pack,
          kind: 'pack',
          badge: pack.id,
          group: t('chat.composer.plugins'),
          apply: () => replace(pack.serialized),
        })
      const visible = remote ? [] : sources.filter(
        (source) => internal || source.visibility !== 'internal',
      )
      const name = (source: (typeof visible)[number]) =>
        (
          source.locales[locale()] ??
          source.locales['zh-CN'] ??
          source.locales['en-US'] ??
          Object.values(source.locales)[0]
        )?.name ?? source.id
      // 有查询词时分节标题带上查询词。
      const trimmed = context.query.trim(),
        dataGroup = trimmed
          ? t('chat.composer.dataMentionSectionMatched', { query: trimmed })
          : t('chat.composer.dataMentionSection')
      for (const entry of dataMentions(
        visible,
        enablement,
        catalogs,
        context.query,
        name,
        t,
      ))
        nextItems.push({
          id: `${entry.sourceId}:${entry.kind}:${entry.nodeId ?? ''}`,
          kind: entry.kind,
          label: entry.label,
          description: entry.subtitle,
          highlight: true,
          group: dataGroup,
          apply: () => {
            if (
              !replace(
                `${serializeDataMentionToken(entry.label, entry.sourceId, entry.kind, entry.nodeId)} `,
              )
            )
              return
            const selections =
              workspace.getSession(session.id)?.dataSourceSelections ?? []
            if (!selections.some((value) => value.sourceId === entry.sourceId))
              void workspace
                .setDataSelections(session.id, [
                  ...selections,
                  { sourceId: entry.sourceId },
                ])
                .then((ok) => {
                  if (!ok)
                    foundation.notices.showNotice(
                      'error',
                      t('shell.preferenceSaveFailed'),
                    )
                })
          },
        })
      if (
        parseMarkdownEditorTokens(mentionText).filter(
          (token) => token.type === 'sessionMention',
        ).length < 3
      ) {
        for (const candidate of [...sessions.values()]
          .filter(
            (candidate) =>
              !candidate.pending &&
              !candidate.archived &&
              !candidate.ephemeralKind &&
              candidate.id !== session.id &&
              // 只提同一台机器上的会话：宿主读不到别的机器上的会话
              candidate.device === session.device &&
              (!query || candidate.title.toLowerCase().includes(query)),
          )
          .sort(
            (a, b) =>
              Number(b.projectId === session.projectId) -
                Number(a.projectId === session.projectId) ||
              b.updatedAt - a.updatedAt,
          )
          .slice(0, 8))
          nextItems.push({
            id: candidate.id,
            kind: 'session',
            label: candidate.title || candidate.id,
            description: '',
            highlight: true,
            group: t('chat.composer.mentionSessions'),
            apply: () =>
              replace(
                `${serializeSessionMention(candidate.title || candidate.id, candidate.id)} `,
              ),
          })
      }
      for (const path of paths)
        nextItems.push({
          id: path.fullPath,
          kind: 'path',
          label: workspaceMentionLabel(path),
          path: path.fullPath,
          directory: path.isDir,
          description: '',
          group: t('chat.composer.mentionPaths'),
          apply: () => replace(`${serializeWorkspaceMention(path)} `),
        })
    }
    return nextItems
  }, [
    open,
    context,
    currentContext,
    featureRevision,
    features.registry.store,
    session.id,
    session.ephemeralKind,
    session.pending,
    session.device,
    session.projectId,
    orchestrator,
    projectWorkspace,
    busy,
    remote,
    cwd,
    skills,
    hosted,
    packs,
    sources,
    enablement,
    catalogs,
    internal,
    mentionText,
    sessions,
    paths,
    replace,
    close,
    composer,
    sending,
    showMcp,
    workspace,
    foundation,
    isSessionVisible,
    editor,
    t,
    locale,
  ])
  const index = Math.min(selected, Math.max(0, items.length - 1))
  function keydown(event: KeyboardEvent) {
    if (!open) return false
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      setSelected(
        (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) %
          (items.length || 1),
      )
      return true
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return true
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && items.length) {
      event.preventDefault()
      items[index]?.apply()
      return true
    }
    return false
  }
  return {
    open,
    kind: context?.kind,
    query: context?.query ?? '',
    items,
    selected: index,
    setSelected,
    close,
    sync,
    keydown,
    // 状态按来源分开：斜杠菜单看 Skill 列表，@ 菜单的文件分节与能力包加载各占一行。
    skillsLoading: !!skills?.loading,
    skillsFailed: !!skills?.failed,
    pathsLoading: pathStatus === 'loading',
    pathsFailed: pathStatus === 'failed',
    pluginsLoading,
  }
}

/**
 * @ 能力包候选：只列已启用且无错误的能力包，按显示名、说明、id、作者与各语言文案匹配。
 * 主输入框与编辑卡的 mention 编辑器共用。
 * @returns 每项带插回正文的 `[@名称](plugin://id) `，名称里的方括号去掉以免破坏链接语法。
 */
export function packMentions(
  packs: readonly PackEntry[],
  query: string,
  t: (key: string) => string,
  locale: AppLocale,
) {
  const needle = query.trim().toLowerCase()
  return packs
    .filter((pack) => pack.enabled && !pack.error)
    .flatMap((pack) => {
      const documents = pack.id === 'documents@builtin',
        localized = pack.locales?.[locale],
        label = documents
          ? t('builtInPlugins.documents.title')
          : localized?.displayName?.trim() || pack.displayName || pack.name,
        description = documents
          ? t('builtInPlugins.documents.description')
          : localized?.description?.trim() || pack.description || ''
      const search = [
        label,
        description,
        pack.id,
        pack.name,
        pack.description,
        pack.developerName,
        ...Object.values(pack.locales ?? {}).flatMap((value) => [
          value.displayName,
          value.description,
        ]),
      ]
        .join(' ')
        .toLowerCase()
      if (needle && !search.includes(needle)) return []
      return [{
        id: pack.id,
        label,
        // 没有说明时回退显示能力包 id。
        description: description || pack.id,
        serialized: `[@${label.replace(/[\[\]]/g, '')}](plugin://${pack.id}) `,
      }]
    })
}
