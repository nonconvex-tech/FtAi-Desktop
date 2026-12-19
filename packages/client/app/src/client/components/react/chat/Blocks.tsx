import { Fragment, memo, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { mcpAppKey } from '@/stores/react/mcp-apps'
import { TodoChecklist } from './RunStatus'
import { McpAppAnchor } from './McpApps'
import { IconAlertCircle, IconBrowser, IconBulb, IconCheck, IconChevronDown, IconChevronRight, IconCopy, IconDatabase, IconFileSearch, IconFileText, IconFold, IconHandClick, IconListCheck, IconLoader2, IconPencil, IconPlayerStop, IconPlug, IconRobotFace, IconTerminal, IconTerminal2, IconTool, IconWallet, IconWorld, IconWorldSearch, type Icon } from '@tabler/icons-react'
import type { ChatBlock, ChatItem, ChatErrorInfo, ToolInputStreamState } from '@/types'
import type { DataSourceCatalogNode } from '@/types/host/data-sources'
import { formatMcpToolName, toolDisplayTitle, toolDisplayScript } from '@/lib/tool-display-title'
import { dataToolKind, dataToolTarget, dataToolVerbKey, formatDurationMs, handedOffPlan, isHandbackCall, isSubAgentToolCall, isWebFetchToolCall, taskItemStatus, webFetchUrl } from '@/lib/chat-task'
import { parseCommand } from '@/lib/command'
import { displayFilePath } from '@/lib/path-display'
import { pluginDisplayName } from '@/lib/plugin-presentation'
import { FTAI_PROVIDER } from '@/lib/managed-providers'
import { subscriptionDetail, useSubscriptionProviders } from '@/lib/subscription-providers'
import { chatImageDrag } from '@/lib/chat-image-drag'
import { resolveDataSourceDisplay } from '@/services/data-sources.service'
import { unwrapUntrustedPageContent } from '@/lib/browser/agent/browser-content-boundary'
import { browserActivityBrowser, browserActivityRunning, isBrowserScreenshotItem, isBrowserScreenshotSource, type BrowserActivityGroup } from '@/lib/chat-browser-activity'
import { activityEntriesImages, activitySummary, computerActivityRunning, currentActivityStep, groupActivityBlocks, mergeConsecutiveActivityEntries, mergeConsecutiveToolItems, toolActivityKind, toolFilePath, type ActivityEntry, type ActivityGroup, type ActivitySummaryPart, type ComputerActivityGroup, type DisplayActivityRow, type MergedToolRun, type ToolActivityKind } from '@/lib/chat-activity'
import { isSendFileItem, sendFileDisplayPayload } from '@/lib/send-file-display'
import { isVisualizeMcpTool, READ_GUIDE_TOOL_NAME } from '@/lib/mcp-app-host'
import { chatErrorCopy, chatErrorMessage, chatErrorTitleKey } from '@/lib/chat-error'
import { DURATION_VISIBLE_MS, formatDuration } from '@/composables/react/chat-presentation'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useClipboard } from '@/composables/react/useClipboard'
import { useOptionalShell } from '@/composables/react/useShell'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { Button } from '../ui/Button'
import { Badge } from '../ui/Badge'
import { cn } from '@/lib/utils'
import { FilePathLabel } from '../panels/FilePathLabel'
import { Markdown, type MarkdownStockCards } from './Markdown'
import { MessageImage, ToolResultImages, TrajectoryThumbnails } from './Images'
import { SendFiles } from './SendFiles'
import { SubAgentCall, SubAgentNote } from './SubAgent'
import { HandoverRow } from './HandoverRow'
import { ToolOutputView, ToolResultView } from './ToolResultView'
import { parseStructuredToolResult, truncateBrowserDocument, type StructuredToolResult } from '@/lib/tool-result-format'
import { dedupeTrajectoryImages, legacyReadImagePath, toolTrajectoryImages } from '@/lib/tool-image'

export function CopyButton({ text }: { text: string }) {
  const { copied, copy } = useClipboard(), { t } = useCoreMessages()
  // 消息操作行的小按钮；复制成功的对勾用 success 色。
  return <Tooltip><TooltipTrigger asChild><Button size="icon-xs" variant="ghost" aria-label={t(copied ? 'common.copied' : 'common.copy')} title={t(copied ? 'common.copied' : 'common.copy')} onClick={() => void copy(text)}>{copied ? <IconCheck className="text-success" aria-hidden="true" /> : <IconCopy aria-hidden="true" />}</Button></TooltipTrigger><TooltipContent>{t(copied ? 'common.copied' : 'common.copy')}</TooltipContent></Tooltip>
}
/** 技术详情和复制内容使用同一组诊断字段；网关正文被丢弃后仍可按错误码和 HTTP 状态排查。 */
function errorDiagnostic(error: ChatErrorInfo, t: ReturnType<typeof useCoreMessages>['t'], providerName?: string, retryCount?: number) {
  const status = error.type === 'failure' || error.type === 'compaction' ? error.status : undefined
  const code = error.type === 'known' ? undefined : error.code
  const details = error.type === 'known' ? undefined : error.message.trim() || undefined
  const diagnostic = [
    providerName ? t('chat.error.card.diagnosticProvider', { value: providerName }) : '',
    status ? t('chat.error.card.diagnosticStatus', { value: `HTTP ${status}` }) : '',
    code ? t('chat.error.card.diagnosticCode', { value: code }) : '',
    error.type === 'failure' && error.providerCode ? t('chat.error.card.providerCode', { value: error.providerCode }) : '',
    retryCount ? t('chat.error.card.retryCount', { count: retryCount }) : '',
    details ? `\n${details}` : '',
  ].filter(Boolean).join('\n')
  return { status, diagnostic, details: (error.type === 'compaction' && (code || status)) || (error.type === 'failure' && error.providerCode) ? diagnostic : details }
}
export function ErrorCard({ error, retryCount, sessionId }: { error: ChatErrorInfo; retryCount?: number; sessionId?: string }) {
  const { t } = useCoreMessages(), application = useApplication(), shell = useOptionalShell(), { copied, copy } = useClipboard()
  // 标题与说明只按错误的数据在渲染时取当前语言的文案；服务商或宿主给的原文只进技术详情。
  const text = chatErrorMessage(error)
  // 错误属于出错的那一轮，不能随用户切换模型而改用另一条路由的恢复操作。旧记录没有路由时只沿用原有额度提示。
  const current = useStore(application.workspace.store, state => sessionId ? state.sessions.get(sessionId)?.selectedProviderName : undefined)
  const local = useStore(application.workspace.store, state => !!sessionId && state.sessions.has(sessionId) && state.sessions.get(sessionId)?.device === undefined)
  const failure = error.type === 'failure' ? error : undefined
  const providerName = failure?.provider ?? current
  const subscriptions = useSubscriptionProviders()
  const subscription = local && shell ? subscriptions.find(item => item.provider === failure?.provider) : undefined
  const copyKind = chatErrorCopy(error)
  const quota = !!shell && copyKind === 'quotaExhausted' && providerName === FTAI_PROVIDER
  const titleKey = subscription && (copyKind === 'quotaExhausted' || copyKind === 'authentication')
    ? 'chat.error.title.provider' : chatErrorTitleKey(error)
  const explanation = <p className="mt-0.5 whitespace-pre-wrap text-sm leading-5 text-muted-foreground">{t(text.key, text.params)}</p>
  const { status, diagnostic, details } = errorDiagnostic(error, t, providerName, retryCount)
  return <section role="alert" aria-live="assertive" className="flex min-w-0 gap-2 border-l border-destructive/25 py-0.5 pl-2.5">
    <IconAlertCircle className="mt-0.5 size-3.5 shrink-0 text-destructive" aria-hidden="true" />
    <div className="min-w-0 flex-1">
      <h3 className="text-sm font-medium text-foreground">{t(titleKey)}</h3>
      {subscription && failure && shell ? <subscription.ErrorRecovery
        code={failure.code}
        {...(failure.status === undefined ? {} : { status: failure.status })}
        {...(failure.providerCode ? { providerCode: failure.providerCode } : {})}
        onOpen={() => { shell.openSettings('models'); shell.setSettingsDetail(subscriptionDetail(subscription.provider)) }}
      >{explanation}</subscription.ErrorRecovery> : explanation}
      {/* 标题已表达错误类型，首屏只留帮助判断下一步的 HTTP 状态。 */}
      {status && <div className="mt-1.5 text-xs text-muted-foreground">HTTP {status}</div>}
      {quota && <Button variant="outline" size="sm" className="mt-2" onClick={() => shell.openSettings('account')}><IconWallet aria-hidden="true" />{t('chat.error.card.openQuotaSettings')}</Button>}
      {details && <details className="group/details mt-1.5 max-w-full">
        <summary className="flex w-fit list-none items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground focus-ring hover:bg-accent/40 hover:text-foreground [&::-webkit-details-marker]:hidden"><IconChevronDown className="size-3 shrink-0 group-open/details:rotate-180" aria-hidden="true" /><span>{t('chat.error.card.technicalDetails')}</span></summary>
        <div className="mt-1 max-w-full">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-xs text-muted-foreground">{t('chat.error.card.troubleshootingOnly')}</span>
            <Button variant="ghost" size="xs" className="shrink-0 text-muted-foreground" onClick={() => void copy(diagnostic)}><IconCopy aria-hidden="true" />{t(copied ? 'common.copied' : 'chat.error.card.copyDetails')}</Button>
          </div>
          <pre className="mt-1 max-h-36 max-w-full overflow-auto whitespace-pre-wrap break-words text-xs leading-4 text-muted-foreground">{details}</pre>
        </div>
      </details>}
    </div>
  </section>
}
/** 首个正文以 --- 开头时，Markdown 渲染出的 hr 会与上方分割线叠成双线，隐藏之。 */
const HIDE_LEADING_HR = '[&>.markdown-html:first-child>hr:first-child]:hidden'
/**
 * stockCardScope 给出正文块在整条消息里的段落标识，没有时退回 itemId 或下标。
 * live 表示这串块的末尾就是正在生成的地方：末尾的步骤组改显示正在执行的那一步（见 ActivityGroupRow）。
 */
export function Blocks({ blocks, streaming = false, live = false, cwd, messageId, sessionId, stockCard, stockCardScope }: { blocks: readonly ChatBlock[]; streaming?: boolean; live?: boolean; cwd?: string; messageId?: string; sessionId?: string; stockCard?: MarkdownStockCards; stockCardScope?(block: Extract<ChatBlock, { type: 'text' }>): string }) {
  const application = useApplication()
  const debugMode = useStore(application.foundation.preferences.store, state => state.debugMode)
  // 子 agent 记录只供摘要卡片取名，委派由轨迹里的委派调用表示；未决策的提问由交互浮层承担。
  const visible = groupActivityBlocks(blocks.filter(block => block.type !== 'subagent' && !(block.type === 'userInput' && !block.decided)), { debugMode })
  return <div className="space-y-3">{visible.map((block, index) => {
    if (block.type === 'activityGroup') return <ActivityGroupRow key={block.key} group={block} streaming={streaming} live={live && index === visible.length - 1} debugMode={debugMode} cwd={cwd} sessionId={sessionId} />
    if (block.type === 'text') return <Markdown key={'text:'+(block.itemId ?? index)} source={block.text} cwd={cwd} messageId={messageId} role="assistant" segment={'text:'+(block.itemId ?? index)} className={index === 0 ? HIDE_LEADING_HR : undefined} stockCard={stockCard} stockCardScope={stockCardScope?.(block) ?? block.itemId ?? `text-${index}`} streaming={streaming} />
    if (block.type === 'reasoning') return <Reasoning key={'reasoning:'+(block.itemId ?? index)} block={block} streaming={streaming} cwd={cwd} />
    if (block.type === 'tool') return <Tool key={block.item.id} item={block.item} streaming={streaming} cwd={cwd} sessionId={sessionId} />
    if (block.type === 'error') return <ErrorCard key={'error:'+index} error={block.error} retryCount={block.retryCount} sessionId={sessionId} />
    if (block.type === 'userInput') return <UserInputSummary key={block.blockId} block={block} />
    if (block.type === 'browserActivity') return <BrowserGroup key={block.key} group={block} streaming={streaming} debugMode={debugMode} cwd={cwd} sessionId={sessionId} />
    if (block.type === 'computerActivity') return <ComputerGroup key={block.key} group={block} streaming={streaming} debugMode={debugMode} cwd={cwd} sessionId={sessionId} />
    if (block.type === 'handback') return <HandoverRow key={'handback:'+block.itemId} id={block.itemId} kind={block.requested ? 'toPlanningRequested' : 'toPlanning'} body={block.text} cwd={cwd} />
    if (block.type === 'subagentNote') return <SubAgentNote key={'subagent-note:'+block.itemId} note={block} sessionId={sessionId} />
    return null
  })}</div>
}
/** 已决策的提问收成一行「模型提问 → 答案」；保密题不回显明文。 */
function UserInputSummary({ block }: { block: Extract<ChatBlock, { type: 'userInput' }> }) {
  const { t } = useCoreMessages()
  const answers = block.answers ? block.questions.map(question => t('chat.questions.answerItem', { header: question.header, answer: question.isSecret ? t('chatContent.answerHidden') : block.answers?.[question.id]?.join(t('chat.questions.answerSeparator')) || t('chat.questions.unanswered') })).join(t('chat.questions.separator')) : ''
  const summary = answers || t(block.interrupted ? 'chat.questions.interrupted' : block.continued ? 'chat.questions.continued' : 'chat.questions.cancelled')
  return <div className="my-2 min-w-0"><div className="flex items-start gap-1.5 text-sm text-muted-foreground">
    {block.interrupted ? <IconAlertCircle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" /> : <IconCheck className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />}
    <div className="min-w-0"><span>{t('chat.questions.title')}</span><span className="mx-1 text-tertiary">→</span><span className="text-foreground">{summary}</span></div>
  </div></div>
}
/** 对话记录里可点开的行：种类（单条 item / 分组 group）、进行中、失败与展开箭头集中在这里，各行只给内容。 */
function TranscriptRowButton({ kind, running = false, error = false, open, chevronVisible = false, onClick, children }: { kind: 'item' | 'group'; running?: boolean; error?: boolean; open: boolean; chevronVisible?: boolean; onClick(): void; children: ReactNode }) {
  return <button type="button" className={cn('transcript-row transcript-row-button', kind === 'group' ? 'transcript-group-row' : 'transcript-item-row', error && 'is-error', running && 'is-running')} aria-expanded={open} onClick={onClick}>
    {children}
    <IconChevronRight className={cn('transcript-disclosure', open && 'is-open', chevronVisible && 'is-visible')} aria-hidden="true" />
  </button>
}
/** 展开状态只有一个来源：用户手动操作过就以手动为准，否则跟随调试模式（调试模式默认全部展开）。 */
function useRowOpen(debugMode: boolean) {
  const [manual, setManual] = useState<boolean | null>(null), open = manual ?? debugMode
  return [open, () => setManual(!open)] as const
}
const Reasoning = memo(function Reasoning({ block, streaming, cwd }: { block: Extract<ChatBlock, { type: 'reasoning' }>; streaming: boolean; cwd?: string }) {
  const messages = useCoreMessages(), { t } = messages, [open, setOpen] = useState(false), active = streaming && !block.endedAt, [now, setNow] = useState(Date.now)
  // 进行中每秒刷新，满 15 秒才挂出实时耗时；老数据没有 endedAt 时不显示。
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  const end = active ? now : block.endedAt, elapsed = end === undefined ? null : Math.max(0, end - block.startedAt)
  const duration = elapsed !== null && elapsed >= DURATION_VISIBLE_MS ? formatDuration(elapsed, messages.locale()) : ''
  return <div className="min-w-0"><TranscriptRowButton kind="item" running={active} open={open} onClick={() => setOpen(!open)}>
    <ActivityIcon kind="reasoning" running={active} />
    <span className="transcript-row-title">{t(active ? 'chat.reasoning.item' : 'chat.reasoning.done')}</span>
    {duration && <span className="transcript-row-meta">· {duration}</span>}
  </TranscriptRowButton>{open && <div className="transcript-item-details"><Markdown source={block.text} cwd={cwd} className="transcript-detail-prose text-muted-foreground font-normal" /></div>}</div>
})

/** 行首图标按种类统一映射（UI-STYLE-GUIDE「Transcript 活动记录」），各行不另选。 */
const ACTIVITY_ICONS: Record<ToolActivityKind | 'reasoning', Icon> = {
  edit: IconPencil, read: IconFileText, search: IconFileSearch, command: IconTerminal2, webSearch: IconWorldSearch, webFetch: IconWorld,
  data: IconDatabase, browser: IconBrowser, computer: IconHandClick, mcp: IconPlug, agent: IconRobotFace, tool: IconTool, todo: IconListCheck, compaction: IconFold, reasoning: IconBulb,
}
/** 行首的种类图标：运行中换成转圈，被中止的命令换成停止图标；失败标红由行上的 is-error 负责。 */
function ActivityIcon({ kind, running = false, aborted = false }: { kind: ToolActivityKind | 'reasoning'; running?: boolean; aborted?: boolean }) {
  const Glyph = running ? IconLoader2 : aborted ? IconPlayerStop : ACTIVITY_ICONS[kind]
  return <Glyph className={'transcript-row-icon'+(running ? ' animate-spin motion-reduce:animate-none' : '')} data-activity-icon={running ? 'running' : aborted ? 'aborted' : kind} aria-hidden="true" />
}

/**
 * 收起的一组步骤（分组规则见 lib/chat-activity）。组头平时是图标加分类摘要，右侧展示组内读取的图片与浏览器/电脑截图缩略图；
 * 回复生成中、这一组位于末尾时，组头改显示正在执行的那一步（沿用那一步自己的行内容），点开后缩略图下移到各自步骤行。
 * 调试模式下默认展开且不合并连续同类步骤，便于完整排查。
 */
const ActivityGroupRow = memo(function ActivityGroupRow({ group, streaming, live, debugMode, cwd, sessionId }: { group: ActivityGroup; streaming: boolean; live: boolean; debugMode: boolean; cwd?: string; sessionId?: string }) {
  const { t } = useCoreMessages(), [open, toggle] = useRowOpen(debugMode)
  const current = live ? currentActivityStep(group.entries) : undefined
  const parts = activitySummary(group.entries)
  const thumbs = useMemo(() => open ? [] : activityEntriesImages(group.entries, cwd), [open, group.entries, cwd])
  const rows: readonly DisplayActivityRow[] = useMemo(() => debugMode ? group.entries : mergeConsecutiveActivityEntries(group.entries), [debugMode, group.entries])
  return <div className="transcript-row-host" data-activity-group={group.key}>
    <TranscriptRowButton kind="group" running={live} open={open} onClick={toggle}>
      {current ? current.type === 'browserActivity' ? <BrowserRowLabel group={current} running={streaming && browserActivityRunning(current)} />
        : current.type === 'computerActivity' ? <ComputerRowLabel group={current} running={streaming && computerActivityRunning(current)} />
        : <ToolRowLabel item={current.item} cwd={cwd} />
        : <><ActivityIcon kind={parts[0]?.kind ?? 'tool'} /><span className="transcript-row-title is-sentence">{parts.map(part => activitySummaryText(part, t)).join(t('chat.tool.activity.separator'))}</span></>}
    </TranscriptRowButton>
    {!open && thumbs.length > 0 && <TrajectoryThumbnails items={thumbs} />}
    {open && <div className="transcript-detail-list">{rows.map(entry => <ActivityEntryRow key={displayRowKey(entry)} entry={entry} streaming={streaming} debugMode={debugMode} cwd={cwd} sessionId={sessionId} />)}</div>}
  </div>
}, (prev, next) => prev.streaming === next.streaming && prev.live === next.live && prev.debugMode === next.debugMode && prev.cwd === next.cwd && prev.sessionId === next.sessionId
  && prev.group.key === next.group.key && sameList(prev.group.entries, next.group.entries, sameEntry))
function displayRowKey(entry: DisplayActivityRow): string {
  if (entry.type === 'reasoning') return 'reasoning:'+entry.itemId
  if (entry.type === 'subagentNote') return 'subagent-note:'+entry.itemId
  if (entry.type === 'browserActivity' || entry.type === 'computerActivity' || entry.type === 'mergedTools') return entry.key
  return entry.item.id
}
function activitySummaryText(part: ActivitySummaryPart, t: (key: string, named?: Record<string, unknown>, plural?: number) => string): string {
  if (part.kind === 'browser') return t(`chat.tool.activity.browser.${part.browser}`)
  if (part.kind === 'computer') return t('chat.tool.activity.computer')
  return t(`chat.tool.activity.${part.kind}`, { count: part.count }, part.count)
}
function ActivityEntryRow({ entry, streaming, debugMode, cwd, sessionId }: { entry: DisplayActivityRow; streaming: boolean; debugMode: boolean; cwd?: string; sessionId?: string }) {
  if (entry.type === 'reasoning') return <Reasoning block={entry} streaming={streaming} cwd={cwd} />
  if (entry.type === 'subagentNote') return <SubAgentNote note={entry} sessionId={sessionId} />
  if (entry.type === 'browserActivity') return <BrowserGroup group={entry} streaming={streaming} debugMode={debugMode} cwd={cwd} sessionId={sessionId} />
  if (entry.type === 'computerActivity') return <ComputerGroup group={entry} streaming={streaming} debugMode={debugMode} cwd={cwd} sessionId={sessionId} />
  if (entry.type === 'mergedTools') return <MergedToolsRow run={entry} streaming={streaming} cwd={cwd} sessionId={sessionId} />
  return <Tool item={entry.item} streaming={streaming} cwd={cwd} sessionId={sessionId} />
}
function BrowserRowLabel({ group, running }: { group: BrowserActivityGroup; running: boolean }) {
  const { t } = useCoreMessages()
  return <>
    <ActivityIcon kind="browser" running={running} />
    <span className="transcript-row-title">{t(`chat.tool.browser.${running ? 'using' : 'used'}.${browserActivityBrowser(group)}`)}</span>
    <span className="transcript-row-meta">· {t('chat.tool.browser.steps', { count: group.items.length }, group.items.length)}</span>
  </>
}
const BrowserGroup = memo(function BrowserGroup({ group, streaming, debugMode = false, cwd, sessionId }: { group: BrowserActivityGroup; streaming: boolean; debugMode?: boolean; cwd?: string; sessionId?: string }) {
  const [open, toggle] = useRowOpen(debugMode), running = streaming && browserActivityRunning(group)
  const thumbs = useMemo(() => open ? [] : dedupeTrajectoryImages(group.items.flatMap(item => toolTrajectoryImages(item, cwd))), [open, group.items, cwd])
  return <div className="transcript-row-host"><TranscriptRowButton kind="group" running={running} open={open} onClick={toggle}>
    <BrowserRowLabel group={group} running={running} />
  </TranscriptRowButton>{!open && thumbs.length > 0 && <TrajectoryThumbnails items={thumbs} />}{open && <div className="transcript-detail-list">{group.items.map(item => <Tool key={item.id} item={item} streaming={streaming} cwd={cwd} sessionId={sessionId} />)}</div>}</div>
}, (prev, next) => prev.streaming === next.streaming && prev.debugMode === next.debugMode && prev.cwd === next.cwd && prev.sessionId === next.sessionId && sameBrowserGroup(prev.group, next.group))

function ComputerRowLabel({ group, running }: { group: ComputerActivityGroup; running: boolean }) {
  const { t } = useCoreMessages()
  return <>
    <ActivityIcon kind="computer" running={running} />
    <span className="transcript-row-title">{t(running ? 'chat.tool.computer.using' : 'chat.tool.computer.used')}</span>
    <span className="transcript-row-meta">· {t('chat.tool.computer.steps', { count: group.items.length }, group.items.length)}</span>
  </>
}
/** 电脑操控步骤子组（与 BrowserGroup 对称）：默认收起并在右侧挂出吸收的临时截图缩略图，展开后缩略图收起并合并连续同类微操。 */
const ComputerGroup = memo(function ComputerGroup({ group, streaming, debugMode = false, cwd, sessionId }: { group: ComputerActivityGroup; streaming: boolean; debugMode?: boolean; cwd?: string; sessionId?: string }) {
  const [open, toggle] = useRowOpen(debugMode), running = streaming && computerActivityRunning(group)
  const thumbs = useMemo(() => open ? [] : dedupeTrajectoryImages(group.allItems.flatMap(item => toolTrajectoryImages(item, cwd))), [open, group.allItems, cwd])
  const rows = useMemo(() => debugMode ? group.items : mergeConsecutiveToolItems(group.items), [debugMode, group.items])
  return <div className="transcript-row-host" data-computer-group={group.key}><TranscriptRowButton kind="group" running={running} open={open} onClick={toggle}>
    <ComputerRowLabel group={group} running={running} />
  </TranscriptRowButton>{!open && thumbs.length > 0 && <TrajectoryThumbnails items={thumbs} />}{open && <div className="transcript-detail-list">{rows.map(row => row.type === 'mergedTools' ? <MergedToolsRow key={row.key} run={row} streaming={streaming} cwd={cwd} sessionId={sessionId} /> : <Tool key={row.id} item={row} streaming={streaming} cwd={cwd} sessionId={sessionId} />)}</div>}</div>
}, (prev, next) => prev.streaming === next.streaming && prev.debugMode === next.debugMode && prev.cwd === next.cwd && prev.sessionId === next.sessionId && sameComputerGroup(prev.group, next.group))

/** 连续多次同类型已完成工具调用（如连续多次悬停、读文件）的合并行，点击后再展开逐条详情。 */
const MergedToolsRow = memo(function MergedToolsRow({ run, streaming, cwd, sessionId }: { run: MergedToolRun; streaming: boolean; cwd?: string; sessionId?: string }) {
  const { t } = useCoreMessages(), [open, setOpen] = useState(false)
  const first = run.items[0]!
  const firstLabel = mergedToolFirstLabel(first, cwd, t)
  const thumbs = useMemo(() => open ? [] : dedupeTrajectoryImages(run.items.flatMap(item => toolTrajectoryImages(item, cwd))), [open, run.items, cwd])
  return <div className="transcript-row-host" data-merged-tools={run.key}>
    <TranscriptRowButton kind="item" open={open} onClick={() => setOpen(!open)}>
      <ActivityIcon kind={run.kind} />
      <span className="transcript-row-title">{t('chat.tool.merged.summary', { first: firstLabel, count: run.items.length })}</span>
    </TranscriptRowButton>
    {!open && thumbs.length > 0 && <TrajectoryThumbnails items={thumbs} />}
    {open && <div className="transcript-detail-list">{run.items.map(item => <Tool key={item.id} item={item} streaming={streaming} cwd={cwd} sessionId={sessionId} />)}</div>}
  </div>
}, (prev, next) => prev.streaming === next.streaming && prev.cwd === next.cwd && prev.sessionId === next.sessionId && prev.run.key === next.run.key && sameList(prev.run.items, next.run.items))

function mergedToolFirstLabel(item: ChatItem, cwd: string | undefined, t: (key: string) => string): string {
  const title = toolDisplayTitle(item)
  if (title) return title
  const path = toolFilePath(item)
  if (path) return displayFilePath(path, { cwd })
  if (item.type === 'toolCall') return formatMcpToolName(item.tool)
  return t('chat.tool.file')
}

/**
 * 分组每次渲染都会重算出新的组对象，但消息写时复制后没改动的 block 与工具条目保持引用（editMessage）：
 * 组里逐项引用相同就视为没变，流式时只有末尾正在增长的那一组重渲染。浏览器与电脑操控分组同样每次新建，按 key 与条目比较。
 */
function sameList<T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean = Object.is) {
  return a === b || (a.length === b.length && a.every((value, index) => same(value, b[index]!)))
}
function sameBrowserGroup(a: BrowserActivityGroup, b: BrowserActivityGroup) {
  return a === b || (a.key === b.key && sameList(a.items, b.items))
}
function sameComputerGroup(a: ComputerActivityGroup, b: ComputerActivityGroup) {
  return a === b || (a.key === b.key && sameList(a.items, b.items) && sameList(a.allItems, b.allItems))
}
function sameEntry(a: ActivityEntry, b: ActivityEntry) {
  return a === b
    || (a.type === 'browserActivity' && b.type === 'browserActivity' && sameBrowserGroup(a, b))
    || (a.type === 'computerActivity' && b.type === 'computerActivity' && sameComputerGroup(a, b))
}

/** 动态工具的文字结果超过 2 万字只显示前 2 万字并注明，免得超长结果拖慢渲染。 */
const TOOL_RESULT_MAX_CHARS = 20_000
/** 数据源返回内容默认只露前 30 行或 4 千字，点击再看全部。 */
const RESULT_PREVIEW_LINES = 30, RESULT_PREVIEW_CHARS = 4000
type DynamicResult = { kind: 'text'; text: string; rawText: string; truncated: boolean; parsed: StructuredToolResult | null } | { kind: 'screenshot'; url: string } | { kind: 'image'; url: string } | { kind: 'link'; text: string; href: string }

const VISUALIZE_GUIDE_MODULES = new Set(['diagram', 'mockup', 'interactive', 'chart'])
function visualizeGuideModulesSummary(args: Record<string, unknown>, t: (key: string) => string): string {
  if (!Array.isArray(args.modules)) return ''
  const seen = new Set<string>()
  const labels: string[] = []
  for (const mod of args.modules) {
    if (typeof mod !== 'string' || !mod || seen.has(mod)) continue
    seen.add(mod)
    labels.push(VISUALIZE_GUIDE_MODULES.has(mod) ? t(`chat.tool.visualizeGuide.modules.${mod}`) : mod)
  }
  return labels.join(' · ')
}

/** 流式工具参数达到该估算 token 数才在行尾挂出数量，避免短工具调用出现瞬时闪烁。 */
const STREAMING_TOKEN_VISIBLE_MIN = 100

function itemStreamingInput(item: ChatItem): ToolInputStreamState | undefined {
  return 'streamingInput' in item ? item.streamingInput : undefined
}

/** 独立秒级计时叶子：流式工具参数超过 15 秒才挂出耗时，避免每 1 秒重绘外层工具行。 */
const StreamingToolElapsed = memo(function StreamingToolElapsed({ startedAt, frozen }: { startedAt: number; frozen: boolean }) {
  const messages = useCoreMessages()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (frozen) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [frozen, startedAt])
  const elapsed = Math.max(0, now - startedAt)
  if (elapsed < DURATION_VISIBLE_MS) return null
  return <span className="transcript-row-meta is-visible tabular-nums">· {formatDuration(elapsed, messages.locale())}</span>
})

/** 流式工具参数的尾部内容只读预览：默认贴底跟随，用户主动向上滚阅时停止拉回底部。 */
function StreamingInputPreview({ preview, truncated }: { preview: string; truncated: boolean }) {
  const { t } = useCoreMessages()
  const preRef = useRef<HTMLPreElement | null>(null)
  const stickBottomRef = useRef(true)
  useEffect(() => {
    const el = preRef.current
    if (el && stickBottomRef.current) el.scrollTop = el.scrollHeight
  }, [preview])
  const onScroll = () => {
    const el = preRef.current
    if (!el) return
    stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
  }
  return <div className="transcript-detail-card text-selectable">
    <section className="transcript-detail-section">
      <span className="transcript-detail-label">{t(truncated ? 'chat.tool.streamingPreviewTailLabel' : 'chat.tool.streamingPreviewLabel')}</span>
      <pre ref={preRef} onScroll={onScroll} className="transcript-detail-pre max-h-60 overflow-auto">{preview}</pre>
    </section>
  </div>
}

type ToolProps = { item: ChatItem; streaming?: boolean; cwd?: string; sessionId?: string }
/** 工具条目的分派：发送的文件与内置可视化直接铺在正文里，Orchestrator 的交接是一行交接行，其余（含留在执行轨迹里的浏览器截图与图片读取）是可展开的工具行。 */
export const Tool = memo(function Tool(props: ToolProps) {
  if (itemStreamingInput(props.item)) return <ToolCall {...props} />
  if (isSendFileItem(props.item)) {
    const payload = sendFileDisplayPayload(props.item, props.cwd)
    if (payload) return <SendFiles payload={payload} sessionId={props.sessionId} />
  }
  if (props.item.type === 'toolCall' && isSubAgentToolCall(props.item) && props.item.status !== 'failed') return <SubAgentCall item={props.item} cwd={props.cwd} sourceId={props.sessionId} />
  const plan = handedOffPlan(props.item)
  if (plan !== undefined) return <HandoverRow id={props.item.id} kind="toExecution" body={plan} cwd={props.cwd} />
  // 交回的那次调用不显示：随后的 handback 块就是那一行
  if (isHandbackCall(props.item)) return null
  if (props.item.type === 'mcpToolCall' && isVisualizeMcpTool(props.item.server, props.item.tool)) {
    if (!props.sessionId || props.item.status === 'failed') return null
    return <div className="my-1 min-w-0" data-tool-id={props.item.id}><McpAppAnchor sessionId={props.sessionId} item={props.item} className="" /></div>
  }
  return <ToolCall {...props} />
})
/**
 * 工具行的主行内容（行首图标、动词、摘要、行号与能力包标记）与详情要用的推导值。
 * 工具行与生成中的步骤组头共用，同一步在两处显示一致。
 */
function useToolRow(item: ChatItem, cwd?: string) {
  const messages = useCoreMessages(), { t, n } = messages, application = useApplication(), status = taskItemStatus(item)
  // 运行与失败只看条目状态；无 status 的条目（网页搜索）两者都不成立。
  const running = status === 'inProgress', failed = status === 'failed', aborted = item.type === 'commandExecution' && !!item.aborted, title = toolDisplayTitle(item)
  const streamingInput = running ? itemStreamingInput(item) : undefined
  // 能力包自带的 MCP 服务器在行尾标出能力包；能力包已卸载时退回 id。
  const pack = item.type === 'mcpToolCall' ? item.pack : undefined
  const packName = useStore(application.composer.store, state => {
    if (pack === undefined) return ''
    const plugin = state.packs.find(entry => entry.id === pack)
    return plugin ? pluginDisplayName(plugin, t) : pack
  })
  const dataKind = dataToolKind(item), dataTarget = useDataTargetLabel(item, messages.locale())
  const webFetch = isWebFetchToolCall(item), screenshot = isBrowserScreenshotItem(item)
  const read = item.type === 'toolCall' && (item.tool === 'read' || item.tool === 'read_image')
  const writeTool = item.type === 'toolCall' && item.tool === 'write'
  const editTool = item.type === 'toolCall' && item.tool === 'edit'
  const filePathTool = read || (streamingInput !== undefined && (writeTool || editTool))
  const visualizeGuide = item.type === 'toolCall' && item.tool === READ_GUIDE_TOOL_NAME
  const args = item.type === 'toolCall' && item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments) ? item.arguments as Record<string, unknown> : {}
  const path = filePathTool ? toolFilePath(item) : undefined
  const verb = streamingInput !== undefined
    ? item.type === 'commandExecution' ? t('chat.tool.preparingCommand')
      : writeTool ? t('chat.tool.writing')
      : editTool ? t('chat.tool.editing')
      : read ? t('chat.tool.reading')
      : webFetch ? t('chat.tool.fetching')
      : visualizeGuide ? t('chat.tool.visualizeGuide.reading')
      : dataKind ? t(dataToolVerbKey(dataKind, status))
      : t('chat.tool.preparingCall')
    : item.type === 'commandExecution' ? t(item.aborted ? 'chat.tool.runAborted' : failed ? 'chat.tool.runFailed' : running ? 'chat.tool.running' : 'chat.tool.ran')
    : item.type === 'contextCompaction' ? t(failed ? 'chat.tool.compactFailed' : running ? 'chat.tool.compacting' : 'chat.tool.compacted')
    : item.type === 'todoList' ? t('chat.tool.updateTodos') : item.type === 'webSearch' ? t('chat.tool.searchedWeb')
    : screenshot ? t(failed ? 'chat.tool.callFailed' : running ? 'chat.tool.calling' : 'chat.browserScreenshot.label')
    : dataKind ? t(dataToolVerbKey(dataKind, status))
    : webFetch ? t(failed ? 'chat.tool.fetchFailed' : running ? 'chat.tool.fetching' : 'chat.tool.fetched')
    : visualizeGuide ? t(failed ? 'chat.tool.visualizeGuide.failed' : running ? 'chat.tool.visualizeGuide.reading' : 'chat.tool.visualizeGuide.read')
    : read ? t(failed ? 'chat.tool.readFailed' : running ? 'chat.tool.reading' : 'chat.tool.read')
    : t(failed ? 'chat.tool.callFailed' : running ? 'chat.tool.calling' : 'chat.tool.called')
  // 原操作信息：无展示标题时作为主行摘要，有标题时保留在详情顶部；无标题的浏览器截图与网页搜索一样只展示动词文案。
  const original = item.type === 'commandExecution' ? parseCommand(item.command).command
    : item.type === 'mcpToolCall' ? `${item.server} · ${item.tool}`
    : item.type === 'contextCompaction' ? t(item.error?.code ? chatErrorTitleKey(item.error) : 'chat.tool.context')
    : item.type === 'todoList' ? t('chat.todo.progress', { done: n(item.todos.filter(todo => todo.status === 'completed').length), total: n(item.todos.length) })
    : screenshot || item.type === 'webSearch' ? ''
    : item.type === 'dynamicToolCall' ? item.tool
    : dataKind ? dataTarget : webFetch ? webFetchUrl(item) || item.tool
    : visualizeGuide ? visualizeGuideModulesSummary(args, t)
    : filePathTool ? path ? displayFilePath(path, { cwd }) : t('chat.tool.file') : formatMcpToolName(item.tool)
  const summary = title ?? original
  // 自然语言摘要（展示标题、待办进度、上下文、数据源名、可视化模块名）用正文字体，命令、工具名、地址等标识符用等宽字体。
  const plainSummary = !!title || item.type === 'todoList' || item.type === 'contextCompaction' || !!dataKind || visualizeGuide
  const lineRange = item.type === 'toolCall' && item.tool === 'read' ? readLineRangeText(readLineRange(item, args), t) : undefined
  const streamingTokens = streamingInput && streamingInput.estimatedTokens >= STREAMING_TOKEN_VISIBLE_MIN
    ? t('chat.tool.streamingTokens', { tokens: n(streamingInput.estimatedTokens, { notation: 'compact', maximumFractionDigits: 1 }) })
    : ''
  // FTShare 拒绝这次查询（限额、短时限流、套餐受限）：常显的警示色纯文字，不加底色；原因与入口在回答下方的提示卡里
  const ftshareLimit = item.type === 'toolCall' ? item.ftshareLimit : undefined
  const row = <>
    <ActivityIcon kind={toolActivityKind(item)} running={running} aborted={aborted} />
    {/* 有标题时不显示动词前缀，运行、失败与中止只留读屏文字（状态在图标上） */}
    {title ? (running || failed || aborted) && <span className="sr-only">{verb}</span> : <span className="shrink-0 transcript-row-verb">{verb}</span>}
    {!title && filePathTool ? <FilePathLabel path={summary} tone="inherit" className="min-w-0" /> : summary && <span className={'transcript-row-title'+(plainSummary ? '' : ' font-mono text-xs')}>{summary}</span>}
    {lineRange && <span className="transcript-row-meta">{lineRange}</span>}
    {streamingTokens && <span className="transcript-row-meta is-visible tabular-nums">· {streamingTokens}</span>}
    {streamingInput && <StreamingToolElapsed startedAt={streamingInput.startedAt} frozen={!!streamingInput.frozen} />}
    {ftshareLimit && <span className="shrink-0 text-xs text-warning" data-ftshare-limit={ftshareLimit.kind}>{t('dataSources.ftshareLimit.rowBadge.'+ftshareLimit.kind)}</span>}
    {packName && <Badge>{t('chat.tool.fromPlugin', { name: packName })}</Badge>}
  </>
  return { t, application, status, running, failed, title, dataKind, webFetch, visualizeGuide, screenshot, read, args, path, verb, original, summary, streamingInput, row }
}
/** 生成中步骤组头里正在执行的那一步：只要主行内容。 */
function ToolRowLabel({ item, cwd }: { item: ChatItem; cwd?: string }) {
  return useToolRow(item, cwd).row
}
/** 参数与文本结果保留原查看入口；MCP App 的位置与应用持有的实例分开。 */
function ToolCall({ item, streaming = false, cwd, sessionId }: ToolProps) {
  const { t, application, status, running, failed, title, dataKind, webFetch, visualizeGuide, screenshot, read, args, path, verb, original, summary, streamingInput, row } = useToolRow(item, cwd), [open, setOpen] = useState(false)
  const appKey = mcpAppKey(sessionId ?? '', item.id)
  const app = useStore(application.mcpApps.store, state => state.entries.get(appKey))
  const hasApp = !streaming && !!sessionId && item.type === 'mcpToolCall' && !!item.resourceUri
  const appUsable = hasApp && app?.phase !== 'failed'
  const detailOpen = appUsable ? !app?.collapsed : open
  const thumbs = useMemo(() => detailOpen ? [] : toolTrajectoryImages(item, cwd), [detailOpen, item, cwd])
  const titledOperation = !title || item.type === 'commandExecution' || item.type === 'webSearch' || item.type === 'dynamicToolCall' ? '' : read ? path ?? '' : toolDisplayScript(item) ?? original
  const argumentsJson = item.type === 'mcpToolCall' || item.type === 'toolCall' ? toJson(item.arguments) : ''
  const resultJson = item.type === 'mcpToolCall' ? toJson(item.result) : ''
  const webSearchDetail = item.type === 'webSearch' ? item.query.trim() : ''
  // 浏览器截图只接受 data: 与宿主截图附件，远程地址直接忽略以免外发请求；其他动态工具只内联 data: 图片，远程地址改成待确认链接。
  const dynamicResults: DynamicResult[] = item.type === 'dynamicToolCall' ? (item.contentItems ?? []).flatMap((content): DynamicResult[] => content.type === 'inputText' ? [buildDynamicTextResult(content.text)]
    : screenshot ? (isBrowserScreenshotSource(content.imageUrl) ? [{ kind: 'screenshot', url: content.imageUrl }] : [])
    : content.imageUrl.startsWith('data:image/') ? [{ kind: 'image', url: content.imageUrl }] : [{ kind: 'link', text: t('chat.image.link', { alt: t('chat.tool.resultImageAlt') }), href: content.imageUrl }]) : []
  // 新结果已有宿主附件时直接显示附件；按路径预览只兼容未保存图片结果的旧会话。
  const imageRead = item.type === 'toolCall' && read && args.type === 'image' && !item.resultImages?.length, canPreviewImageRead = imageRead && status === 'completed'
  const readImageFailed = item.type === 'toolCall' && item.tool === 'read_image' && (failed || !!item.error)
  const streamingPreview = streamingInput?.preview
  const hasStreamingPreview = running && !!streamingPreview
  // 流式预览结束进入本地执行态时自动收起，避免执行完成后直接展开原始参数卡片。
  useEffect(() => {
    if (!hasStreamingPreview && running) setOpen(false)
  }, [hasStreamingPreview, running])
  // 进行中仅当达到流式内容预览门槛时允许展开；完成后按类型与实际内容判断。
  const hasDetail = hasStreamingPreview || (!running && (item.type === 'dynamicToolCall' ? dynamicResults.length > 0 : !!title || (
    item.type === 'commandExecution' ? true
      : item.type === 'mcpToolCall' ? !!argumentsJson || !!resultJson
      : item.type === 'contextCompaction' ? !!item.error
      : item.type === 'todoList' ? item.todos.length > 0
      : item.type === 'toolCall' ? !!item.resultImages?.length || (visualizeGuide ? failed || !!item.error : !webFetch && (read ? canPreviewImageRead || readImageFailed : !!item.output || !!item.error || !!argumentsJson))
      : !!webSearchDetail)))
  const errorText = item.type === 'contextCompaction' && item.error
    ? [t(chatErrorMessage(item.error).key), errorDiagnostic(item.error, t).details].filter(Boolean).join('\n')
    : 'error' in item && item.error?.message ? t('chat.tool.error', { value: item.error.message }) : ''
  return <div className="transcript-row-host" data-tool-id={item.id}>
    {hasDetail ? <TranscriptRowButton kind="item" running={running} error={failed} open={detailOpen} chevronVisible={hasStreamingPreview} onClick={() => appUsable ? application.mcpApps.toggle(appKey) : setOpen(!open)}>{row}</TranscriptRowButton>
      : <span className={cn('transcript-row transcript-row-static transcript-item-row', failed && 'is-error', running && 'is-running')}>{row}</span>}
    {!detailOpen && thumbs.length > 0 && <TrajectoryThumbnails items={thumbs} />}
    {sessionId && item.type === 'mcpToolCall' && <McpAppAnchor sessionId={sessionId} item={item} active={!streaming} />}
    {open && hasDetail && <div className="transcript-item-details">
      {hasStreamingPreview ? <StreamingInputPreview preview={streamingPreview} truncated={!!streamingInput?.previewTruncated} /> : <>
        {titledOperation && <div className="transcript-detail-card text-selectable"><section className="transcript-detail-section"><pre className="transcript-detail-pre">{titledOperation}</pre></section></div>}
        {item.type === 'commandExecution' ? <CommandCard item={item} failed={failed} titled={!!title} />
          : item.type === 'mcpToolCall' && <div className="transcript-detail-card text-selectable">
            {argumentsJson && <section className="transcript-detail-section"><span className="transcript-detail-label">{t('chat.tool.argumentsLabel')}</span><pre className="transcript-detail-pre">{argumentsJson}</pre></section>}
            {resultJson && <section className="transcript-detail-section"><span className="transcript-detail-label">{t('chat.tool.resultLabel')}</span><pre className="transcript-detail-pre">{resultJson}</pre></section>}
          </div>}
        {/* 待办清单与思考一样按自然语言长文的 prose 密度。 */}
        {item.type === 'todoList' ? <div className="transcript-detail-prose"><TodoChecklist todos={item.todos} /></div>
          : item.type === 'contextCompaction' ? errorText && <p className="transcript-detail-error">{errorText}</p>
          : item.type === 'dynamicToolCall' ? <DynamicResults results={dynamicResults} failed={failed} />
          : item.type === 'toolCall' && dataKind ? <DataResult argumentsJson={argumentsJson} output={item.output ?? ''} error={errorText} />
          // read、web_fetch 与 visualize_read_guide 原本省略超长正文；失败时给出具体原因。
          : item.type === 'toolCall' && ((title && (read || webFetch)) || readImageFailed || visualizeGuide) && (failed || item.error) ? <p className="transcript-detail-error">{errorText || verb}</p>
          : item.type === 'toolCall' && !webFetch && !visualizeGuide && (!read || canPreviewImageRead) ? imageRead ? <ReadImagePreview path={legacyReadImagePath(item, cwd)} name={summary} />
            : <>
              {item.output && <ToolOutputView output={item.output} failed={failed} />}
              {errorText && <p className="transcript-detail-error">{errorText}</p>}
              {!item.output && !errorText && argumentsJson && <div className="transcript-detail-card text-selectable"><section className="transcript-detail-section"><span className="transcript-detail-label">{t('chat.tool.argumentsLabel')}</span><pre className="transcript-detail-pre">{argumentsJson}</pre></section></div>}
            </>
          : webSearchDetail && <p className="transcript-detail-text">{webSearchDetail}</p>}
        {item.type === 'toolCall' && !!item.resultImages?.length && <ToolResultImages images={item.resultImages} />}
      </>}
    </div>}
  </div>
}
function CommandCopyButton({ copied, title, label, onCopy }: { copied: boolean; title: string; label: string; onCopy(): void }) {
  return <button type="button" className="transcript-command-copy-btn" title={title} onClick={event => { event.stopPropagation(); onCopy() }}>{copied ? <IconCheck className="size-3 text-success" aria-hidden="true" /> : <IconCopy className="size-3" aria-hidden="true" />}<span>{label}</span></button>
}
/** 命令执行的终端卡片：头部 shell、失败标签、耗时与两个复制按钮，内容区是 $ 提示行与输出。 */
function CommandCard({ item, failed, titled }: { item: Extract<ChatItem, { type: 'commandExecution' }>; failed: boolean; titled: boolean }) {
  const { t } = useCoreMessages(), command = useClipboard(), output = useClipboard()
  const parsed = parseCommand(item.command), text = item.aggregatedOutput ?? ''
  return <div className="transcript-command-card">
    <div className="transcript-command-header">
      <div className="transcript-command-meta">
        <IconTerminal className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="transcript-command-shell">{parsed.shell || 'terminal'}</span>
        {failed && <span className="transcript-status-pill is-error">{t('chat.tool.runFailed')}</span>}
        {!!item.durationMs && <span className="transcript-command-duration">{formatDurationMs(item.durationMs)}</span>}
      </div>
      <div className="transcript-command-actions">
        <CommandCopyButton copied={command.copied} title={t(command.copied ? 'chat.tool.copied' : 'chat.tool.copyCommand')} label={t(command.copied ? 'chat.tool.copied' : 'chat.tool.command')} onCopy={() => { if (parsed.command) void command.copy(parsed.command) }} />
        {text && <CommandCopyButton copied={output.copied} title={t(output.copied ? 'chat.tool.copied' : 'chat.tool.copyOutput')} label={t(output.copied ? 'chat.tool.copied' : 'chat.tool.output')} onCopy={() => void output.copy(text)} />}
      </div>
    </div>
    <div className="transcript-command-content text-selectable">
      <div className="transcript-command-prompt-row"><span className="transcript-command-prompt" aria-hidden="true">$</span><span className={'transcript-command-text'+(titled ? ' whitespace-pre-wrap' : '')}>{parsed.command}</span></div>
      {text ? <div className="transcript-command-output">{text}</div>
        : <div className={'transcript-command-empty'+(failed ? ' is-error' : '')}><span>{t(failed ? 'chat.tool.runFailed' : 'chat.tool.noOutputSuccess')}</span></div>}
    </div>
  </div>
}
/** 动态工具只显示结果：每段文字一个限高、框内滚动的等宽框，失败时红框显示原文（含错误码）。 */
function DynamicResults({ results, failed }: { results: readonly DynamicResult[]; failed: boolean }) {
  const { t, n } = useCoreMessages(), application = useApplication(), drag = useRef<string | null>(null)
  useEffect(() => () => { chatImageDrag.end(drag.current); drag.current = null }, [results])
  // 与正文链接一致：交给统一的资源打开入口确认，组件本身不发起网络请求。
  const openLink = (href: string) => (event: MouseEvent<HTMLAnchorElement>) => { event.preventDefault(); event.stopPropagation(); if (event.button === 0 || event.button === 1) void application.content.requestLink(href) }
  const screenshotName = t('chat.browserScreenshot.alt')
  const screenshots = results.flatMap(result => result.kind === 'screenshot' ? [{ source: result.url, name: screenshotName }] : [])
  let screenshotIndex = 0
  return <div className="transcript-tool-results">{results.map((result, index) => result.kind === 'text' ? <Fragment key={index}>
    {!failed && result.parsed ? <ToolResultView parsed={result.parsed} rawText={result.rawText} dataToolResult onOpenLink={openLink} />
      : <pre data-tool-result="" data-tool-result-error={failed ? '' : undefined} className={'transcript-tool-result'+(failed ? ' is-error' : '')}>{result.text}</pre>}
    {result.truncated && <p data-tool-result-truncated="" className="transcript-detail-empty">{t('chat.tool.resultTruncated', { count: n(TOOL_RESULT_MAX_CHARS) })}</p>}
  </Fragment> : result.kind === 'screenshot' ? <MessageImage key={`${index}:${result.url}`} source={result.url} name={screenshotName} title={screenshotName} openLabel={t('chat.browserScreenshot.open')} downloadName="screenshot" gallery={screenshots} index={screenshotIndex++} />
    : result.kind === 'image' ? <img key={index} data-tool-result-image="" src={result.url} alt={t('chat.tool.resultImageAlt')} className="transcript-tool-result-image" onDragStart={event => { drag.current = chatImageDrag.start(event.nativeEvent, { kind: 'dataUrl', dataUrl: result.url }) }} onDragEnd={() => { chatImageDrag.end(drag.current); drag.current = null }} />
    : <a key={index} href="#" className="markdown-resource-link markdown-image-remote focus-ring" title={result.href} data-resource-href={result.href} onClick={openLink(result.href)}>{result.text}</a>)}</div>
}
/** 数据源工具：入参是模型构造的查询参数，返回内容是查到的数据或读到的文档。 */
function DataResult({ argumentsJson, output, error }: { argumentsJson: string; output: string; error: string }) {
  const { t } = useCoreMessages(), [expanded, setExpanded] = useState(false)
  const lines = output ? output.split('\n').length : 0, collapsible = lines > RESULT_PREVIEW_LINES || output.length > RESULT_PREVIEW_CHARS
  const head = output.split('\n').slice(0, RESULT_PREVIEW_LINES).join('\n')
  const shown = !collapsible || expanded ? output : head.length > RESULT_PREVIEW_CHARS ? `${head.slice(0, RESULT_PREVIEW_CHARS)}…` : head
  return <div className="transcript-detail-card text-selectable">
    {argumentsJson && <section className="transcript-detail-section"><span className="transcript-detail-label">{t('chat.tool.argumentsLabel')}</span><pre className="transcript-detail-pre">{argumentsJson}</pre></section>}
    {output && <section className="transcript-detail-section"><span className="transcript-detail-label">{t('chat.tool.resultLabel')}</span><pre className="transcript-detail-pre">{shown}</pre>
      {collapsible && <button type="button" className="focus-ring mt-1 flex items-center gap-1 self-start rounded-sm text-xs text-muted-foreground hover:text-foreground" aria-expanded={expanded} onClick={event => { event.stopPropagation(); setExpanded(!expanded) }}>
        {t(expanded ? 'chat.tool.data.showLess' : 'chat.tool.data.showAllLines', { count: lines })}<IconChevronDown className={'size-3 transition-transform'+(expanded ? ' rotate-180' : '')} aria-hidden="true" />
      </button>}
    </section>}
    {error && <p className="transcript-detail-error transcript-detail-section">{error}</p>}
  </div>
}
/** 旧会话图片 read 的按需预览：展开时才读，读到前显示加载文案；可拖进输入框成为原文件的图片附件。 */
function ReadImagePreview({ path, name }: { path: string | null; name: string }) {
  const { t } = useCoreMessages(), application = useApplication(), [image, setImage] = useState<string | null>(), drag = useRef<string | null>(null)
  useEffect(() => {
    let active = true
    setImage(path ? undefined : null)
    if (path) void application.content.readImage(path).then(url => { if (active) setImage(url ?? null) })
    return () => { active = false; chatImageDrag.end(drag.current); drag.current = null }
  }, [application, path])
  return <div className="transcript-detail-card max-w-1/2 w-fit self-start">
    {image === undefined ? <p className="transcript-detail-empty transcript-detail-section">{t('chat.tool.loadingImagePreview')}</p>
      : image ? <img src={image} alt={t('chat.tool.imagePreviewAlt', { name })} className="block h-auto max-h-72 max-w-full" onDragStart={event => { drag.current = path ? chatImageDrag.start(event.nativeEvent, { kind: 'path', path }) : null }} onDragEnd={() => { chatImageDrag.end(drag.current); drag.current = null }} />
      : <p className="transcript-detail-error transcript-detail-section">{t('chat.tool.imagePreviewUnavailable')}</p>}
  </div>
}
/**
 * 数据工具入参里的 `{ sourceId, nodeId, query }` 解析成「源名 · 条目标题/搜索词」：源名取已安装包的 locales，
 * 条目标题查目录树；目录按源懒加载，加载完成前先退回 id。
 */
function useDataTargetLabel(item: ChatItem, locale: string) {
  const application = useApplication(), { t } = useCoreMessages(), kind = dataToolKind(item), { sourceId, nodeId, query } = dataToolTarget(item)
  const label = useStore(application.composer.store, state => {
    if (!kind) return ''
    if (!sourceId) {
      const base = t('chat.tool.data.allSources')
      return kind === 'search' && query ? `${base} · ${query}` : base
    }
    const source = state.sources.find(entry => entry.id === sourceId), catalog = state.catalogs[sourceId]
    const name = source ? resolveDataSourceDisplay(source.locales, source.id, locale).name : sourceId
    if (kind === 'search') return query ? `${name} · ${query}` : name
    const title = nodeId ? catalog ? findNodeTitle(catalog.roots, nodeId) ?? nodeId : nodeId : ''
    return title ? `${name} · ${title}` : name
  })
  // 只对已安装的源加载目录；未安装的源查不到目录，直接展示 id。
  const needsCatalog = useStore(application.composer.store, state => !!kind && !!nodeId && !state.catalogs[sourceId] && state.sources.some(entry => entry.id === sourceId))
  useEffect(() => { if (needsCatalog) void application.composer.ensureDataCatalog(sourceId) }, [application, needsCatalog, sourceId])
  return label
}
function findNodeTitle(nodes: readonly DataSourceCatalogNode[], nodeId: string): string | undefined {
  for (const node of nodes) {
    if (node.id === nodeId) return node.title
    const found = node.kind === 'category' ? findNodeTitle(node.children, nodeId) : undefined
    if (found) return found
  }
}
function toJson(value: unknown): string {
  if (value == null) return ''
  try { return JSON.stringify(value, null, 2) } catch { return String(value) }
}
/** 按字符（不是 UTF-16 码元）截到上限，不把表情这类多码元字符截成半个。 */
function truncateResultText(text: string): { text: string; truncated: boolean } {
  if (text.length <= TOOL_RESULT_MAX_CHARS) return { text, truncated: false }
  let count = 0, end = 0
  for (const char of text) {
    if (count === TOOL_RESULT_MAX_CHARS) return { text: text.slice(0, end), truncated: true }
    count++; end += char.length
  }
  return { text, truncated: false }
}
/** 剥离不可信外层边界后先尝试解析结构化文档，再按上限截断，避免长网页被截断在闭合标签前导致结构化失效。 */
function buildDynamicTextResult(rawText: string): Extract<DynamicResult, { kind: 'text' }> {
  const unwrapped = unwrapUntrustedPageContent(rawText)
  const parsed = parseStructuredToolResult(unwrapped)
  if (parsed?.kind === 'browserDocument') {
    const { doc, truncated } = truncateBrowserDocument(parsed, TOOL_RESULT_MAX_CHARS)
    return { kind: 'text', text: truncateResultText(unwrapped).text, rawText: unwrapped, truncated, parsed: doc }
  }
  const truncated = truncateResultText(unwrapped)
  return { kind: 'text', ...truncated, rawText: unwrapped, parsed: truncated.truncated ? null : parsed }
}
/**
 * 完成态优先用实际返回的行范围（文件末尾可能截短），否则用请求参数。宿主的 read 只在没读完时注明
 * 「Showing lines a-b」，0.12 的会话写的是「Returned lines: a - b」。
 */
function readLineRange(item: ChatItem, args: Record<string, unknown>): { start?: number; end?: number } | undefined {
  const match = item.type === 'toolCall' ? item.output?.match(/^Returned lines:\s*(\d+)\s*-\s*(\d+)$/m) ?? item.output?.match(/\bShowing lines (\d+)-(\d+)\b/) : undefined
  if (match) return { start: Number(match[1]), end: Number(match[2]) }
  const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
  const start = number(args.start_line), end = number(args.end_line)
  return start === undefined && end === undefined ? undefined : { start, end }
}
function readLineRangeText(range: { start?: number; end?: number } | undefined, t: (key: string, params?: Record<string, unknown>) => string): string | undefined {
  if (!range) return undefined
  if (range.start !== undefined && range.end !== undefined) return range.start === range.end ? t('chat.tool.readLineMeta', { line: range.start }) : t('chat.tool.readLineRangeMeta', { start: range.start, end: range.end })
  if (range.start !== undefined) return t('chat.tool.readFromLineMeta', { start: range.start })
  if (range.end !== undefined) return t('chat.tool.readToLineMeta', { end: range.end })
}
