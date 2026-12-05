import { onRemoteDevice } from '@/lib/session-location'
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useStore } from 'zustand'
import { chatCreateSessionIds, FTSHARE_WEBSITE_URL, ftshareLimitNoticeInMessages, scheduleToolTaskIds } from '@/lib/answer-cards'
import { scheduleFrequencyLabel, systemTimeZone } from '@/lib/schedule-timing'
import { IconAlertCircle, IconChevronDown, IconCopy, IconDownload, IconFileDiff, IconFolderOpen } from '@tabler/icons-react'
import type { Message as ChatMessage, FtshareLimitNotice, Session, TurnChangeFileSummary, TurnChangeSummary } from '@/types'
import { formatDuration } from '@/composables/react/chat-presentation'
import { FTSHARE_SOURCE_ID } from '@/stores/react/ftshare-migration'
import { isSidebarPreviewArtifactKind, type GeneratedArtifactCandidate } from '@/lib/generated-artifacts'
import { revealInFileManagerKey } from '@/lib/reveal-label'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import { Markdown } from './Markdown'
import { TurnFileDiff, turnChangeDisplayPath } from './ContentDialog'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { FilePathLabel } from '../panels/FilePathLabel'
import { FileTypeIcon } from '../panels/FileTypeIcon'
import { useDeviceName, useRemoteDevice } from '@/composables/react/useRemoteDevice'
import { ARTIFACT_ICONS, ArtifactOpenMenu } from './ArtifactOpen'
import { Button, IconButton } from '@ftai/design-system'
import { useChatTurnCardProviders } from '@/lib/chat-turn-cards-registry'
import type { ChatTurnToolCall } from '@ftai/plugin-sdk-internal/app'

const PREVIEW_LIMIT = 3, FILE_BATCH_SIZE = 10
const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path
const NO_SESSIONS: ReadonlyMap<string, Session> = new Map()

/**
 * 整轮结束后的产出：报告、产物卡与本轮改动卡，各卡直接排在消息的 space-y-3 里。
 * 产物由本轮净变化派生；异步 stat/标题只回到原消息，不读取 Office/PDF 二进制。
 */
export function Outputs({ message, cwd }: { message: ChatMessage; cwd?: string }) {
  const app = useApplication()
  // 远程设备上的会话产出的文件在那台设备上，本机打不开（lib/session-location.ts）：只列出名字
  const session = app.workspace.getSession(message.sessionId)
  if (onRemoteDevice(session)) return <RemoteOutputs message={message} cwd={cwd} session={session!} />
  return <LocalOutputs message={message} cwd={cwd} />
}

/**
 * 远程会话这一轮的产出：报告照常显示（正文在消息里）；改动与交付的文件只列文件名，注明在哪台设备上，
 * 不在本机预览、打开或比对。最多列 {@link FILE_BATCH_SIZE} 个，其余的只报个数。
 */
function RemoteOutputs({ message, cwd, session }: { message: ChatMessage; cwd?: string; session: Session }) {
  const { t, n } = useCoreMessages(), name = useDeviceName(useRemoteDevice(session))
  const paths = [...new Set([
    ...(message.turnChanges?.files ?? []).filter(file => file.kind !== 'delete').map(file => file.path),
    ...(message.presentedFiles ?? []).map(file => file.path),
  ])]
  const shown = paths.slice(0, FILE_BATCH_SIZE), more = paths.length - shown.length
  return <>
    {message.report && <ReportCard report={message.report} cwd={cwd} />}
    {paths.length > 0 && <section className="rounded-surface border border-border/70 bg-background px-3 py-2.5" aria-label={t('chat.remote.outputsLabel', { device: name })} data-remote-outputs>
      <ul className="flex min-w-0 flex-col gap-1">
        {shown.map(path => <li key={path} className="flex min-w-0 items-center gap-2 text-sm" title={path}>
          <FileTypeIcon name={fileName(path)} className="size-4 shrink-0" />
          <span className="min-w-0 truncate">{fileName(path)}</span>
        </li>)}
      </ul>
      {more > 0 && <p className="mt-1 text-xs text-muted-foreground">{t('chat.remote.outputsMore', { count: n(more) }, more)}</p>}
      <p className="mt-1.5 text-xs text-muted-foreground">{t('chat.remote.outputsOnDevice', { device: name })}</p>
    </section>}
  </>
}

/** 本轮的报告卡：复制与导出用的是消息里的正文，本机与远程会话一样。 */
function ReportCard({ report, cwd }: { report: NonNullable<ChatMessage['report']>; cwd?: string }) {
  const application = useApplication(), { t } = useCoreMessages()
  const failed = () => application.foundation.notices.showNotice('error', t('shell.noticeActionFailed'))
  return <section className="w-full rounded-surface surface-card bg-card text-card-foreground"><header className="flex flex-row items-center justify-between gap-y-1.5 p-6"><h3 className="text-sm font-semibold leading-none tracking-tight">{report.title}</h3><div className="flex gap-1">
    <IconButton variant="ghost" size="lg" label={t('common.copy')} onClick={() => void application.content.copy(report.markdown).catch(failed)} icon={<IconCopy aria-hidden="true" />} />
    <IconButton variant="ghost" size="lg" label={t('chatContent.export')} onClick={() => void application.content.exportReport(report.title, report.markdown).catch(failed)} icon={<IconDownload aria-hidden="true" />} />
  </div></header><div className="p-6 pt-0"><Markdown source={report.markdown} cwd={cwd} /></div></section>
}

function LocalOutputs({ message, cwd }: { message: ChatMessage; cwd?: string }) {
  const application = useApplication(), { t } = useCoreMessages(), [artifacts, setArtifacts] = useState<(GeneratedArtifactCandidate & { title: string })[]>([])
  // 打开失败是每张卡各自的状态：按路径存文案键（切换语言时跟着变），列表重建时一并清空。
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  useEffect(() => {
    let active = true
    const apply = (value: (GeneratedArtifactCandidate & { title: string })[]) => { if (active) { setArtifacts(value); setErrors({}) } }
    void application.content.artifacts(message.turnChanges, message.presentedFiles ?? []).then(apply).catch(() => apply([]))
    return () => { active = false }
  }, [application, message.turnChanges, message.presentedFiles])
  function clearError(path: string) { setErrors(({ [path]: _removed, ...rest }) => rest) }
  return <>
    {message.report && <ReportCard report={message.report} cwd={cwd} />}
    {artifacts.map(artifact => { const Icon = ARTIFACT_ICONS[artifact.kind], type = t('generatedArtifact.kinds.'+artifact.kind), error = errors[artifact.path], revealLabel = t(revealInFileManagerKey())
      return <section key={artifact.path} className="overflow-hidden rounded-surface border border-border/70 bg-background" aria-label={t('generatedArtifact.cardLabel', { type, title: artifact.title })}><div className="flex items-center gap-3 px-3 py-3">
        <div className="flex size-9 shrink-0 items-center justify-center text-link"><Icon className="size-4" aria-hidden="true" /></div>
        <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium text-foreground">{artifact.title}</p><p className="mt-0.5 text-xs text-muted-foreground">{type}</p>{error && <p className="mt-1 text-xs text-destructive" role="alert">{t(error)}</p>}</div>
        {isSidebarPreviewArtifactKind(artifact.kind) ? <div className="flex shrink-0 items-center gap-1">
          <Tooltip><TooltipTrigger asChild><IconButton variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground" label={revealLabel} onClick={() => void application.content.revealFile(artifact.path).catch(() => application.foundation.notices.showNotice('error', t('sidePanel.tabMenu.file.revealFailed')))} icon={<IconFolderOpen aria-hidden="true" />} /></TooltipTrigger><TooltipContent side="top">{revealLabel}</TooltipContent></Tooltip>
          <Button variant="outline" size="md" onClick={() => void application.content.previewFile(artifact.path, message.sessionId)}>{t('generatedArtifact.open')}</Button>
        </div> : <ArtifactOpen artifact={artifact} ownerId={message.sessionId} onOpened={() => clearError(artifact.path)} onFailed={key => setErrors(value => ({ ...value, [artifact.path]: key }))} />}
      </div></section> })}
    {message.turnChanges && message.turnChanges.files.length > 0 && <TurnChanges key={message.turnChanges.sessionId+':'+message.turnChanges.turnId} summary={message.turnChanges} />}
  </>
}

/** 产物卡上的「打开方式」按钮：菜单与摘要卡片的「产出」共用，失败显示在卡片上。 */
function ArtifactOpen({ artifact, ownerId, onOpened, onFailed }: { artifact: GeneratedArtifactCandidate; ownerId: string; onOpened(): void; onFailed(key: string): void }) {
  const { t } = useCoreMessages()
  return <ArtifactOpenMenu artifact={artifact} ownerId={ownerId} onOpened={onOpened} onFailed={onFailed}>
    <Button variant="outline" size="md" className="shrink-0 gap-1.5">{t(artifact.kind === 'website' ? 'webOpen.chooseBrowser' : 'documentOpen.chooseApplication')}<IconChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" /></Button>
  </ArtifactOpenMenu>
}

/** 本轮改动卡：默认三项紧凑预览；用户展开后才启用内部滚动与触底续载。调用方按会话与轮次换 key 重置展开状态。 */
function TurnChanges({ summary }: { summary: TurnChangeSummary }) {
  const application = useApplication(), shell = useOptionalShell(), { t, n } = useCoreMessages()
  const [expanded, setExpanded] = useState(false), [count, setCount] = useState(PREVIEW_LIMIT), list = useRef<HTMLDivElement>(null), sentinel = useRef<HTMLDivElement>(null)
  // 下标是读两侧内容时的文件下标，与宿主的记录一一对应。
  const files = useMemo(() => summary.files.map((file, index) => ({ file, index, path: turnChangeDisplayPath(summary, file) })), [summary])
  const totals = useMemo(() => summary.files.reduce((total, file) => ({ added: total.added + file.added, removed: total.removed + file.removed }), { added: 0, removed: 0 }), [summary])
  const single = files.length === 1, hidden = Math.max(0, files.length - PREVIEW_LIMIT), more = expanded && count < files.length
  useEffect(() => {
    const root = list.current, target = sentinel.current
    if (!more || !root || !target || typeof IntersectionObserver === 'undefined') return
    // 每批渲染后重新观察：哨兵仍在可视范围内时初次回调会继续续载，直到填满或列完。
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) setCount(value => value + FILE_BATCH_SIZE) }, { root, rootMargin: '0px 0px 80px 0px' })
    observer.observe(target)
    return () => observer.disconnect()
  }, [more, count])
  // 点文件进审阅面板并定位；面板不可用时 content 退回对话框里的单文件对比。
  const select = (index: number) => void application.content.previewDiff(summary, index)
  const path = (entry: (typeof files)[number]) => <DiffPreview summary={summary} entry={entry} onSelect={() => select(entry.index)} />
  return <section className="overflow-hidden rounded-surface border border-border/70 bg-background" aria-label={t('chat.turnChanges.summaryLabel', { count: files.length })}>
    <header className={'flex items-center gap-3 px-3 py-3 '+(single ? '' : 'border-b border-border/60')}>
      <div className="flex size-9 shrink-0 items-center justify-center rounded-2xl bg-muted text-muted-foreground"><IconFileDiff className="size-4" aria-hidden="true" /></div>
      <div className="min-w-0 flex-1">
        {single ? <div className="flex max-w-full min-w-0 items-baseline gap-1 text-left text-sm font-medium"><span className="shrink-0 text-foreground">{t('chat.tool.editedFile')}</span>{path(files[0]!)}</div> : <p className="text-sm font-medium text-foreground">{t('chat.tool.editedFiles', { count: files.length })}</p>}
        <p className="mt-0.5 text-xs"><span className="text-success">+{n(totals.added)}</span><span className="ml-2 text-destructive">−{n(totals.removed)}</span></p>
      </div>
      {/* 「审核」打开整轮审阅，不定位文件；没有右栏外壳时退回第一个文件的对比。 */}
      <Button variant="outline" size="md" onClick={() => { if (!shell?.panels.openReview(summary.sessionId, summary.turnId)) select(0) }}>{t('chat.turnChanges.review')}</Button>
    </header>
    {!single && <div>
      <div ref={list} className={expanded ? 'max-h-40 overflow-y-auto' : ''}><div className={'py-1.5 '+(hidden ? '' : 'pb-2')}>
        {files.slice(0, count).map(entry => <div key={entry.index} data-turn-change-preview-anchor className="flex w-full min-w-0 items-baseline gap-2 px-3 py-1.5 text-left text-sm hover:bg-accent/60">{path(entry)}<span className="shrink-0 text-xs text-success">+{n(entry.file.added)}</span><span className="shrink-0 text-xs text-destructive">−{n(entry.file.removed)}</span></div>)}
        {more && <div ref={sentinel} className="h-px w-full" aria-hidden="true" />}
      </div></div>
      {hidden > 0 && <button type="button" className="soft-ring flex w-full items-center justify-start gap-1 border-t border-border/40 px-3 py-2 text-left text-xs text-muted-foreground hover:bg-accent/60 focus-visible:soft-ring-active" aria-expanded={expanded} onClick={() => { setCount(expanded ? PREVIEW_LIMIT : PREVIEW_LIMIT + FILE_BATCH_SIZE); setExpanded(!expanded) }}>
        {t(expanded ? 'chat.turnChanges.showLess' : 'chat.turnChanges.showMore', { count: hidden })}<IconChevronDown className={'size-3 '+(expanded ? 'rotate-180' : '')} aria-hidden="true" />
      </button>}
    </div>}
  </section>
}

/**
 * 路径悬停浮出本文件的对比：对比内容在预览打开时才读。
 * Radix Tooltip 只能以触发器定位，宽度按所在文件行（多文件时的 data-turn-change-preview-anchor）换算。
 */
function DiffPreview({ summary, entry, onSelect }: { summary: TurnChangeSummary; entry: { file: TurnChangeFileSummary; index: number; path: string }; onSelect(): void }) {
  const { n } = useCoreMessages(), trigger = useRef<HTMLButtonElement>(null), [rowWidth, setRowWidth] = useState(0)
  return <Tooltip disableHoverableContent={false} onOpenChange={open => { const button = trigger.current; if (open && button) setRowWidth((button.closest<HTMLElement>('[data-turn-change-preview-anchor]') ?? button).getBoundingClientRect().width) }}>
    <TooltipTrigger asChild><button ref={trigger} type="button" className="soft-ring inline-flex min-w-0 flex-1 items-baseline rounded-md text-left focus-visible:soft-ring-active" onClick={onSelect}><FilePathLabel path={entry.path} className="min-w-0 flex-1" /></button></TooltipTrigger>
    <TooltipContent side="bottom" align="center" sideOffset={8} collisionPadding={12} style={{ '--turn-change-preview-row-width': `${rowWidth}px` } as CSSProperties} className="w-[min(48rem,calc(var(--turn-change-preview-row-width)-1.5rem),calc(100vw-1.5rem))] max-w-none rounded-surface bg-popover p-0 backdrop-blur-none">
      <div className="flex min-w-0 items-baseline gap-3 px-3 py-2 text-xs"><FilePathLabel path={entry.path} className="min-w-0 flex-1" /><span className="shrink-0 text-success">+{n(entry.file.added)}</span><span className="shrink-0 text-destructive">−{n(entry.file.removed)}</span></div>
      <div className="max-h-[min(28rem,calc(100vh-5rem))] overflow-y-auto overscroll-contain border-t border-border/60"><TurnFileDiff summary={summary} index={entry.index} /></div>
    </TooltipContent>
  </Tooltip>
}

/**
 * FTShare 限额提示卡：这一轮的 `data_query` 被网关以限额、短时限流或套餐受限拒绝时排在回答下方各卡最前（每轮至多一张）。
 * 已登录且自动带账号 Key 时本机没有可改的，只给官网；未登录、没拿到账号 Key 或用了手填 Key 时，另给直达 FTShare 详情页的入口去填或换 Key。
 * 远程设备上的会话用的是那台设备的凭据，本机设置改不到，也不给这个入口。
 */
function FtshareLimitCard({ notice, sessionId }: { notice: FtshareLimitNotice; sessionId: string }) {
  const application = useApplication(), shell = useOptionalShell(), scope = useCoreMessages(), { t, n } = scope, key = 'dataSources.ftshareLimit.'
  const limit = notice.rateLimit === undefined ? undefined : n(notice.rateLimit)
  const wait = notice.retryAfterSeconds ? formatDuration(retryWaitMs(notice.retryAfterSeconds), scope.locale()) : undefined
  const meta = limit && wait ? t(key+'meta.limitAndRetry', { limit, duration: wait }) : limit ? t(key+'meta.limitOnly', { limit }) : wait ? t(key+'meta.retryOnly', { duration: wait }) : ''
  const description = t(key+'description.'+notice.kind+'.'+notice.authMode)
  const hint = notice.authMode === 'unauthenticatedSignedOut' ? t(key+'unauthenticatedApiKeyHint') : notice.authMode === 'unauthenticatedSignedIn' ? t(key+'signedInMissingKeyHint') : ''
  const openWebsite = () => void application.content.requestLink(FTSHARE_WEBSITE_URL)
  // 没有数据源设置页的应用实例不给这个入口；先切到「数据源」页再进 FTShare 详情：openSettings 会清掉详情
  const local = !onRemoteDevice(application.workspace.getSession(sessionId))
  const openSettings = shell && local && application.dataSourcesSettings && notice.authMode !== 'accountKey' ? () => { shell.openSettings('dataSources'); shell.setSettingsDetail(FTSHARE_SOURCE_ID) } : undefined
  return <section role="status" aria-label={t(key+'label')} data-ftshare-limit={notice.kind} data-ftshare-auth={notice.authMode} className="flex items-start gap-3 rounded-surface border border-border/70 bg-background px-3 py-3">
    <IconAlertCircle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
    {/* 文字与按钮同在一个可换行的行里：放不下时按钮整组换到文字下方，与文字左对齐 */}
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2.5">
      <div className="min-w-60 flex-1">
        <p className="text-sm font-medium text-foreground">{t(key+'title.'+notice.kind)}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">{meta ? t(key+'withMeta', { description, meta }) : description}</p>
        {hint && <p className="mt-1 text-xs text-foreground">{hint}</p>}
      </div>
      <div className="flex shrink-0 gap-1.5">
        {openSettings ? <>
          <Button variant="ghost" size="md" onClick={openWebsite}>{t(key+'openWebsite')}</Button>
          <Button variant="outline" size="md" onClick={openSettings}>{t(key+'openSettings')}</Button>
        </> : <Button variant="outline" size="md" onClick={openWebsite}>{t(key+'openWebsite')}</Button>}
      </div>
    </div>
  </section>
}

/** 等待时长的取整：不足 1 分钟按秒，否则向上取整到分钟（满 60 分钟由 formatDuration 写成小时加分钟）。 */
function retryWaitMs(seconds: number): number {
  const total = Math.ceil(seconds)
  return (total < 60 ? total : Math.ceil(total / 60) * 60) * 1000
}

/** 提取本轮所有工具调用摘要，供已注册的每轮产物卡插件按需派生卡片。 */
function collectTurnToolCalls(messages: readonly ChatMessage[]): readonly ChatTurnToolCall[] {
  const result: ChatTurnToolCall[] = []
  for (const message of messages) {
    for (const block of message.blocks ?? []) {
      if (block.type !== 'tool' || block.item.type !== 'toolCall') continue
      const item = block.item
      result.push({
        tool: item.tool,
        status: item.status === 'failed' ? 'failed' : item.status === 'completed' ? 'completed' : 'inProgress',
        ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
        ...(typeof item.output === 'string' ? { output: item.output } : {}),
      })
    }
  }
  return result
}

/** FTShare 限额提示卡、定时任务卡、打开聊天卡与插件每轮产物卡：只看整轮里的工具结果，回答还在生成时就显示。 */
export function AnswerCards({ messages }: { messages: readonly ChatMessage[] }) {
  const application = useApplication(), scope = useCoreMessages(), { t } = scope
  const ids = useMemo(() => scheduleToolTaskIds(messages), [messages]), chats = useMemo(() => chatCreateSessionIds(messages), [messages])
  const ftshareLimit = useMemo(() => ftshareLimitNoticeInMessages(messages), [messages])
  const turnTools = useMemo(() => collectTurnToolCalls(messages), [messages])
  const turnCardProviders = useChatTurnCardProviders()
  const sessionId = messages[0]?.sessionId ?? ''
  // 没有聊天卡时不订阅会话表：流式增量每次都换新的 sessions，订阅了就会逐 token 重绘。
  const schedules = useStore(application.content.store, state => state.schedules), sessions = useStore(application.workspace.store, state => chats.length ? state.sessions : NO_SESSIONS)
  const [opening, setOpening] = useState(false), busy = useRef(false)
  useEffect(() => { if (ids.length) void application.content.ensureSchedules() }, [application, ids])
  // 归档的对话先恢复再打开；统一走聊天定位入口，切回聊天视图并清侧聊未读。打开期间整组按钮禁用。
  async function openChat(id: string) {
    if (busy.current) return
    busy.current = true; setOpening(true)
    try {
      const session = application.workspace.getSession(id)
      const restored = !!session && (!session.archived || await application.sessionOperations.restore(id))
      // 打开失败的提示走 page 模式。
      if (!restored || !application.chatNavigation.openSession(id)) application.foundation.notices.showNotice('error', t('chat.chatCreateResult.openFailed'), { page: true })
    } finally { busy.current = false; setOpening(false) }
  }
  return <>{ftshareLimit && <FtshareLimitCard notice={ftshareLimit} sessionId={messages[0]!.sessionId} />}
    {ids.flatMap(id => { const task = schedules.find(entry => entry.id === id); return task ? [<section key={id} className="overflow-hidden rounded-surface border border-border/70 bg-background" aria-label={t('automations.chatCard.label', { name: task.title })}><div className="flex items-center gap-3 px-3 py-3"><div className="min-w-0 flex-1"><p className="truncate text-sm font-medium text-foreground">{task.title}</p><p className="mt-0.5 truncate text-xs text-muted-foreground">{scheduleFrequencyLabel(task, scope.locale(), t, systemTimeZone())}</p></div>{application.automations && <Button variant="outline" size="md" className="shrink-0" aria-label={t('automations.chatCard.openLabel', { name: task.title })} onClick={() => application.automations!.reveal({ mode: 'edit', automationId: task.id })}>{t('common.open')}</Button>}</div></section>] : [] })}
    {chats.flatMap(id => { const session = sessions.get(id); return session ? [<div key={id} className="flex items-center gap-3 rounded-surface border border-border/70 bg-background px-3 py-3"><p className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{session.title}</p><Button variant="outline" size="md" className="shrink-0" disabled={opening} aria-label={t('chat.chatCreateResult.openLabel', { title: session.title })} onClick={() => void openChat(id)}>{t('chat.chatCreateResult.open')}</Button></div>] : [] })}
    {turnTools.length > 0 && turnCardProviders.map(provider => { const Card = provider.component; return <Card key={provider.id} sessionId={sessionId} tools={turnTools} /> })}</>
}
