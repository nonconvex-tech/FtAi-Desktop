import { useEffect, type RefObject } from 'react'
import { useStore } from 'zustand'
import { IconFolder, IconMessage, IconPuzzle } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { usePathMentions } from '@/composables/react/usePathMentions'
import type { Suggestion, Suggestions, SuggestionTrigger } from '@/composables/react/useSuggestions'
import { parseMarkdownEditorTokens, serializeDataMentionToken, serializeSessionMention } from '@/lib/markdown-links'
import { onRemoteDevice } from '@/lib/session-location'
import { serializeWorkspaceMention, workspaceMentionLabel } from '@/lib/workspace-mentions'
import { dataMentions, sourceSelection } from '@/stores/react/composer-data'
import type { Session } from '@/types'
import { FileTypeIcon } from '../panels/FileTypeIcon'
import { Badge } from '../ui/Badge'
import { SuggestionGroupLabel, SuggestionIcon, SuggestionMenu, SuggestionStatus } from './SuggestionMenu'

interface MentionMenuProps {
  suggestions: Suggestions
  trigger: SuggestionTrigger
  anchor: RefObject<HTMLElement>
}

/** 一条消息最多提几个别的对话。 */
const MAX_SESSION_MENTIONS = 3
const MAX_SESSIONS = 8
/** 标识符样式的标题（如 fund-net-values）用等宽字体，一眼区分接口 id 与中文接口名。 */
const IDENTIFIER_LABEL = /^[A-Za-z0-9_.:/-]+$/

/** 已启用且没有错误的能力包，按显示名、说明、id、作者与各语言文案匹配。 */
function usePlugins(query: string): Suggestion[] {
  const { composer } = useApplication(), { t, locale } = useCoreMessages()
  const packs = useStore(composer.store, (state) => state.packs), needle = query.trim().toLowerCase()
  return packs.filter((pack) => pack.enabled && !pack.error).flatMap((pack) => {
    const documents = pack.id === 'documents@builtin', localized = pack.locales?.[locale()]
    const label = documents ? t('builtInPlugins.documents.title') : localized?.displayName?.trim() || pack.displayName || pack.name
    const description = documents ? t('builtInPlugins.documents.description') : localized?.description?.trim() || pack.description || ''
    const names = Object.values(pack.locales ?? {}).flatMap((value) => [value.displayName, value.description])
    if (![label, description, pack.id, pack.name, pack.description, pack.developerName, ...names].join(' ').toLowerCase().includes(needle)) return []
    return [{
      id: pack.id, leading: <SuggestionIcon icon={IconPuzzle} />, label, description: description || pack.id, badge: `@${pack.id}`,
      group: t('chat.composer.plugins'),
      // 名称里的方括号会破坏链接语法
      insert: `[@${label.replace(/[\[\]]/g, '')}](plugin://${pack.id}) `,
    }]
  })
}

/** 数据源、分类与接口；选中后顺带给这个会话勾上所属的数据源。 */
function useData(query: string, session: Session, enabled: boolean): Suggestion[] {
  const { composer, workspace, identity, foundation } = useApplication(), { t, locale } = useCoreMessages()
  const sources = useStore(composer.store, (state) => state.sources)
  const enablement = useStore(composer.store, (state) => state.enablement)
  const catalogs = useStore(composer.store, (state) => state.catalogs)
  const internal = useStore(identity, (state) => state.account?.internal === true)
  const visible = enabled ? sources.filter((source) => internal || source.visibility !== 'internal') : []
  const loadable = visible.filter((source) => sourceSelection(source, enablement)).map((source) => source.id).join('\n')
  useEffect(() => {
    for (const id of loadable ? loadable.split('\n') : []) void composer.ensureDataCatalog(id)
  }, [composer, loadable])
  function select(sourceId: string) {
    const selections = workspace.getSession(session.id)?.dataSourceSelections ?? []
    if (selections.some((value) => value.sourceId === sourceId)) return
    void workspace.setDataSelections(session.id, [...selections, { sourceId }]).then((saved) => {
      if (!saved) foundation.notices.showNotice('error', t('shell.preferenceSaveFailed'))
    })
  }
  const nameOf = ({ id, locales }: (typeof visible)[number]) =>
    (locales[locale()] ?? locales['zh-CN'] ?? locales['en-US'] ?? Object.values(locales)[0])?.name ?? id
  // 有查询词时分节标题带上查询词。
  const group = query.trim() ? t('chat.composer.dataMentionSectionMatched', { query: query.trim() }) : t('chat.composer.dataMentionSection')
  return dataMentions(visible, enablement, catalogs, query, nameOf, t).map((entry) => ({
    id: `data:${entry.sourceId}:${entry.kind}:${entry.nodeId ?? ''}`,
    // 用「接口 / 分类 / 数据源」标出层级，不用图标
    leading: <Badge tone={entry.kind === 'item' ? 'info' : 'neutral'} className="min-w-9 justify-center">{t('chat.composer.dataMentionKind.' + entry.kind)}</Badge>,
    label: entry.label, mono: IDENTIFIER_LABEL.test(entry.label), highlight: true, description: entry.subtitle, descriptionBeside: true, group,
    insert: `${serializeDataMentionToken(entry.label, entry.sourceId, entry.kind, entry.nodeId)} `,
    run: () => select(entry.sourceId),
  }))
}

/** 同一台机器上的其他对话：宿主读不到别的机器上的。同项目的排前面，再按最近更新。 */
function useSessions({ query, text }: SuggestionTrigger, session: Session): Suggestion[] {
  const { workspace } = useApplication(), { t } = useCoreMessages()
  const sessions = useStore(workspace.store, (state) => state.sessions)
  if (parseMarkdownEditorTokens(text).filter((token) => token.type === 'sessionMention').length >= MAX_SESSION_MENTIONS) return []
  const sameProject = (item: Session) => Number(item.projectId === session.projectId)
  return [...sessions.values()]
    .filter((item) => !item.pending && !item.archived && !item.ephemeralKind && item.id !== session.id && item.device === session.device &&
      item.title.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => sameProject(b) - sameProject(a) || b.updatedAt - a.updatedAt)
    .slice(0, MAX_SESSIONS)
    .map((item) => ({
      id: item.id, leading: <SuggestionIcon icon={IconMessage} />, label: item.title || item.id, highlight: true,
      group: t('chat.composer.mentionSessions'),
      insert: `${serializeSessionMention(item.title || item.id, item.id)} `,
    }))
}

/** 会话输入框的 `@` 菜单：能力包、数据、对话、文件。远程设备上的对话只列那台设备上的对话，其余都是本机的东西。 */
export function MentionMenu({ suggestions, trigger, anchor, session, cwd }: MentionMenuProps & { session: Session; cwd: string }) {
  const { composer } = useApplication(), { t } = useCoreMessages(), { query } = trigger
  const remote = onRemoteDevice(session), root = remote ? '' : cwd
  const loading = useStore(composer.store, (state) => state.loading)
  const plugins = usePlugins(query), data = useData(query, session, !remote), sessions = useSessions(trigger, session)
  const { paths, status } = usePathMentions(root, query)
  const files = paths.map((path): Suggestion => ({
    id: path.fullPath,
    leading: path.isDir ? <SuggestionIcon icon={IconFolder} /> : <span className="react-composer-suggestion-icon" aria-hidden="true"><FileTypeIcon name={path.fullPath} /></span>,
    label: workspaceMentionLabel(path), title: path.fullPath,
    group: t('chat.composer.mentionPaths'),
    insert: `${serializeWorkspaceMention(path)} `,
  }))
  const items = [...(remote ? [] : plugins), ...data, ...sessions, ...files]
  return (
    <SuggestionMenu suggestions={suggestions} query={query} anchor={anchor} label={t('chat.composer.mentionMenu')} items={items}>
      {/* 会话有工作目录时文件分节始终在：没有候选也留标题和状态行。 */}
      {root && !files.length && (
        <>
          <SuggestionGroupLabel>{t('chat.composer.mentionPaths')}</SuggestionGroupLabel>
          <SuggestionStatus>
            {t(status === 'loading' ? 'chat.composer.mentionPathsLoading' : status === 'failed' ? 'chat.composer.mentionPathsFailed' : 'chat.composer.mentionPathsEmpty')}
          </SuggestionStatus>
        </>
      )}
      {!remote && loading && !data.length
        ? <SuggestionStatus>{t('chat.composer.loadingPlugins')}</SuggestionStatus>
        : !items.length && !root && <SuggestionStatus>{t(remote ? 'chat.composer.mentionSessionsEmpty' : 'chat.composer.noMatchingPlugins')}</SuggestionStatus>}
    </SuggestionMenu>
  )
}

/** 编辑已发消息的 `@` 菜单：只列能力包，附件、Skill 与数据源不在这里选。 */
export function PluginMenu({ suggestions, trigger, anchor }: MentionMenuProps) {
  const { t } = useCoreMessages(), items = usePlugins(trigger.query)
  return (
    <SuggestionMenu suggestions={suggestions} query={trigger.query} anchor={anchor} label={t('chat.composer.plugins')} items={items}>
      {!items.length && <SuggestionStatus>{t('chat.composer.noMatchingPlugins')}</SuggestionStatus>}
    </SuggestionMenu>
  )
}
