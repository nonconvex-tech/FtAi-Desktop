import { useMemo, type ReactNode } from 'react'
import {
  ChatSummaryRow,
  ChatSummarySection,
  Disclosure,
  useFeatureActions,
  useMessages,
  useShellNotice,
  useSidePanel,
  useWorkspace,
} from '@ftai/plugin-sdk/app'
import {
  track,
  useAttachFiles,
  useChatSourceProviders,
  useInternalUser,
  useOpenSessionFile,
  useSessionActivity,
  useSessionInProject,
  useSourceLabels,
  type ChatSourceContext,
  type SourceLabels,
} from '@ftai/plugin-sdk-internal/app'
import type { FeatureIcon, MessageScope } from '@ftai/plugin-sdk/features'
import { IconDatabase, IconDots, IconFile, IconFolder, IconLink, IconPaperclip, IconPhoto, IconPlug, IconWorld } from '@tabler/icons-react'
import { deriveSources, type Source, type WebPage } from '../sources.ts'

/** 卡片里只放这么多行，其余在「查看全部」。 */
const CARD_ROWS = 3

function iconOf(source: Source): FeatureIcon {
  switch (source.kind) {
    case 'file': return source.image ? IconPhoto : 'directory' in source.file && source.file.directory ? IconFolder : IconFile
    case 'link': return IconLink
    case 'data': return IconDatabase
    case 'tool': return IconPlug
    case 'web': return IconWorld
    case 'provider': return source.entry.icon
  }
}

export function createViews(scope: MessageScope) {
  function useSources(sessionId: string) {
    const activity = useSessionActivity(sessionId)
    const internal = useInternalUser()
    const providers = useChatSourceProviders()
    const panels = useSidePanel()
    const { showNotice } = useShellNotice()
    const messages = useMessages(scope)
    const locale = messages.locale()
    const context = useMemo<ChatSourceContext>(() => ({
      sessionId,
      locale,
      openFeatureTab: (featureId, surface, data) => panels.openFeatureTab(featureId, surface, data),
      showNotice: (kind, message) => showNotice(kind, message),
    }), [sessionId, locale, panels, showNotice])
    return useMemo(
      () => deriveSources(activity, { providers, context, internal }),
      [activity, providers, context, internal],
    )
  }

  function useActions(sessionId: string) {
    const { t } = useMessages(scope), panels = useSidePanel(), actions = useFeatureActions('sources'), openFile = useOpenSessionFile(), { showNotice } = useShellNotice()
    const failed = () => showNotice('error', t('openFailed'))
    const showAll = () => { if (!panels.openFeatureTab('sources', 'side', {})) failed() }
    // 埋点只记摘要卡片上的点击：点某一项（按来源类型）与「查看全部」；右栏列表里的点击不记。
    return {
      showAll() { track('sources', 'list.open'); showAll() },
      openUrl(url: string) { void actions.openInSidePanel(url).catch(failed) },
      open(source: Source) {
        track('sources', 'open', { kind: source.kind === 'provider' ? source.providerId : source.kind })
        if (source.kind === 'file') void openFile(sessionId, source.file).then(opened => { if (!opened) failed() }, failed)
        else if (source.kind === 'link') this.openUrl(source.url)
        else if (source.kind === 'provider') {
          if (source.entry.onOpen) source.entry.onOpen()
          else showAll()
        } else showAll()
      },
    }
  }

  function labelOf(source: Source, labels: SourceLabels) {
    switch (source.kind) {
      case 'file': return source.name
      case 'link': return source.title
      case 'data': return labels.dataSource(source.sourceId)
      case 'tool': return labels.mcpServer(source.server)
      case 'web': return scope.t('web.title')
      case 'provider': return source.entry.label
    }
  }

  function titleOf(source: Source): string | undefined {
    if (source.kind === 'file') return source.path || undefined
    if (source.kind === 'link') return source.url
    if (source.kind === 'provider') return source.entry.title
    return undefined
  }

  /** 卡片里的「来源」。没有来源时，项目内整块不显示；项目外卡片没有别的内容，给一行添加文件的入口。 */
  function Section({ sessionId }: { sessionId: string }) {
    const { t, n } = useMessages(scope), sources = useSources(sessionId), labels = useSourceLabels(), actions = useActions(sessionId)
    const inProject = useSessionInProject(sessionId), attach = useAttachFiles(sessionId)
    if (!sources.length) {
      if (inProject || !attach) return null
      return <ChatSummarySection title={t('title')}><ChatSummaryRow icon={IconPaperclip} label={t('addFiles')} onClick={attach} /></ChatSummarySection>
    }
    return <ChatSummarySection title={t('title')} count={n(sources.length)}>
      {sources.slice(0, CARD_ROWS).map(source => <ChatSummaryRow
        key={source.key}
        icon={iconOf(source)}
        label={labelOf(source, labels)}
        title={titleOf(source)}
        onClick={() => actions.open(source)}
      />)}
      <ChatSummaryRow icon={IconDots} label={t('viewAll')} onClick={actions.showAll} />
    </ChatSummarySection>
  }

  function Pages({ pages, open }: { pages: readonly WebPage[]; open(url: string): void }) {
    return <ul className="mt-1 space-y-0.5">{pages.map(page => <li key={page.url}>
      <button type="button" className="soft-ring block max-w-full truncate rounded-sm text-left text-xs text-link hover:underline focus-visible:soft-ring-active" title={page.url} onClick={() => open(page.url)}>{page.title}</button>
    </li>)}</ul>
  }

  function Details({ source, labels, actions }: { source: Source; labels: SourceLabels; actions: ReturnType<typeof useActions> }) {
    const { t, n } = useMessages(scope)
    const hint = (children: ReactNode) => <p className="mt-0.5 break-words text-xs leading-5 text-muted-foreground">{children}</p>
    switch (source.kind) {
      case 'file': return <>{hint(t(source.attached ? 'file.attached' : 'file.mentioned'))}{source.path && hint(<span className="break-all">{source.path}</span>)}</>
      case 'link': return <>{hint(t('link.provided'))}{hint(<span className="break-all">{source.url}</span>)}</>
      case 'data': return <ul className="mt-1 space-y-0.5">{source.nodes.map(node => <li key={node.id} className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">{node.id ? labels.dataNode(source.sourceId, node.id) ?? node.title ?? node.id : t('data.wholeSource')}</span>
        <span className="shrink-0 tabular-nums">{t('data.calls', { count: n(node.calls) }, node.calls)}</span>
      </li>)}</ul>
      case 'tool': return <ul className="mt-1 space-y-0.5">{source.tools.map(tool => <li key={tool.name} className="truncate text-xs text-muted-foreground">{t('tool.calls', { name: tool.name, count: n(tool.calls) }, tool.calls)}</li>)}</ul>
      case 'web': return <>
        {source.searches > 0 && <>
          {hint(t('web.searched', { count: n(source.searches) }, source.searches))}
          <ul className="mt-1 space-y-0.5">{source.queries.map(query => <li key={query} className="break-words text-xs text-foreground">{query}</li>)}</ul>
        </>}
        {source.pages.length > 0 && <div className="mt-2">
          {hint(t('web.opened', { count: n(source.pages.length) }, source.pages.length))}
          <Pages pages={source.pages} open={actions.openUrl} />
        </div>}
        {/* -ms-2.5 让箭头与上面的说明文字左对齐，列表再用 ps-2.5 退回原位 */}
        {source.results.length > 0 && <Disclosure
          size="xs"
          label={t('web.results', { count: n(source.results.length) }, source.results.length)}
          className="mt-2 -ms-2.5"
          contentClassName="ps-2.5"
        >
          <Pages pages={source.results} open={actions.openUrl} />
        </Disclosure>}
      </>
      case 'provider': return <>{source.entry.renderDetails?.() ?? null}</>
    }
  }

  /** 完整列表：显示标签所在会话的来源，详情在每一条下面直接列出。 */
  function Panel() {
    const { t } = useMessages(scope), { sessionId } = useWorkspace()
    if (!sessionId) return null
    return <PanelContent key={sessionId} sessionId={sessionId} empty={t('empty')} />
  }
  function PanelContent({ sessionId, empty }: { sessionId: string; empty: string }) {
    const sources = useSources(sessionId), actions = useActions(sessionId)
    const dataIds = useMemo(() => sources.flatMap(source => source.kind === 'data' ? [source.sourceId] : []), [sources])
    const labels = useSourceLabels(dataIds)
    if (!sources.length) return <p role="status" className="p-4 text-sm text-muted-foreground">{empty}</p>
    return <div className="h-full overflow-y-auto p-3">
      <ul className="settings-card">{sources.map(source => {
        const Icon = iconOf(source)
        const openable = source.kind === 'file' || source.kind === 'link' || (source.kind === 'provider' && Boolean(source.entry.titleOpenable && source.entry.onOpen))
        const label = labelOf(source, labels)
        return <li key={source.key} className="px-4 py-3">
          <div className="flex items-center gap-2">
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            {openable
              ? <button type="button" className="soft-ring min-w-0 truncate rounded-sm text-left text-sm font-medium hover:underline focus-visible:soft-ring-active" onClick={() => actions.open(source)}>{label}</button>
              : <h3 className="min-w-0 truncate text-sm font-medium">{label}</h3>}
          </div>
          <div className="ms-6"><Details source={source} labels={labels} actions={actions} /></div>
        </li>
      })}</ul>
    </div>
  }
  return { Section, Panel }
}
