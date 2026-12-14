import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { IconChevronDown, IconChevronRight, IconLoader2, IconPlayerStop, IconPrompt } from '@tabler/icons-react'
import type { ChatRetryState } from '@/types'
import type { StockCardSnapshot } from '@/types/stock-quote'
import type { PresentedChatMessage } from '@/lib/chat-turn-presentation'
import { messageLayout, answerText, DURATION_VISIBLE_MS, formatDuration, markdownAsText, isPromptMessage } from '@/composables/react/chat-presentation'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { resolveSessionWorkspace } from '@/lib/workspace'
import { chatErrorOf, chatErrorTitleKey } from '@/lib/chat-error'
import { goalVisibleRounds } from '@/lib/chat-goal'
import { formatMessageTime } from '@/lib/time'
import { taskItemStatus } from '@/lib/chat-task'
import { numberMessageAnnotations, applyMessageAnnotationHighlights, updateMessageAnnotationActiveState, fileSelectionReferences, otherNonMessageReferences } from '@/lib/chat-annotation'
import { useChatFeatures } from './context'
import { Markdown, type MarkdownStockCards } from './Markdown'
import { logger } from '@/lib/logger'
import { SystemNote } from './SystemNote'
import { Blocks, CopyButton, ErrorCard } from './Blocks'
import { AnswerCards, Outputs } from './Outputs'
import { AttachmentList } from './AttachmentList'
import { ReferencePill, ReviewCommentChip, SentFileSelections, SentMessageAnnotations } from './ReferenceChips'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { HandoffMilestone } from '../panels/Worktrees'
import { MessageAction, MessageEditCard } from './MessageEdit'
import { TurnUsageButton } from './TurnUsage'
import { ensureInlineSkillGestures, resolveMessageSkills } from '@/lib/skill-gestures'
import type { Skill } from '@/types'

const EMPTY_ANSWER: ReturnType<typeof messageLayout>['answer'] = []
const EMPTY_SKILLS: readonly Skill[] = []

function hasMoreThanLines(text: string, max: number): boolean {
  let lines = 1, pos = -1
  while ((pos = text.indexOf('\n', pos + 1)) !== -1) {
    lines += 1
    if (lines > max) return true
  }
  return false
}

function useElapsed(start: number, end: number, running: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  return Math.max(0, (running ? now : end) - start)
}

/** 独立秒级计时叶子：避免定时刷新引起整条 Message（Blocks / Markdown / AnswerCards）周期性重渲染。 */
const TurnDurationText = memo(function TurnDurationText({ start, end, working }: { start: number; end: number; working: boolean }) {
  const scope = useCoreMessages(), { t } = scope
  const elapsed = useElapsed(start, end, working)
  const duration = formatDuration(elapsed, scope.locale())
  return <>{t(working ? elapsed >= 1000 ? 'chat.message.workingFor' : 'chat.message.working' : 'chat.message.processed', { duration })}</>
})

/** 仅在非流式且渲染操作栏时挂载并惰性计算纯文本复制内容，流式期间零调用 markdownAsText。 */
const AssistantCopyButton = memo(function AssistantCopyButton({ answer, content }: { answer: ReturnType<typeof messageLayout>['answer']; content: string }) {
  const features = useChatFeatures()
  const markdownBlocks = useStore(features.registry.store, state => state.markdown)
  const copyText = useMemo(() => markdownAsText(answer.length ? answerText(answer) : content, markdownBlocks), [answer, content, markdownBlocks])
  return copyText ? <CopyButton text={copyText} /> : null
})

export const Message = memo(function Message({ entry, cwd: providedCwd, embedded = false, last = false, canEdit, canFork, historical = false }: {
  entry: PresentedChatMessage; cwd?: string; embedded?: boolean; last?: boolean; canEdit?: boolean; canFork?: boolean; historical?: boolean
}) {
  const { message } = entry, application = useApplication(), messages = useCoreMessages(), { t, n } = messages
  // 相对资源仍按所属对话解析；只订阅实际 cwd，避免滚动/其他消息增量替换会话对象时重绘整列气泡。
  const cwd = useStore(application.workspace.store, state => {
    if (providedCwd != null) return providedCwd
    const session = state.sessions.get(message.sessionId)
    return session ? resolveSessionWorkspace(session, [...state.projects]).cwd || undefined : undefined
  })
  const reasoning = useStore(application.workspace.store, state => state.showReasoning)
  const debugMode = useStore(application.foundation.preferences.store, state => state.debugMode)
  const [open, setOpen] = useState(debugMode), [expanded, setExpanded] = useState(false)
  // 切换调试模式时同步折叠态：开启默认展开轨迹方便排查，关闭收回保持清爽。
  useEffect(() => { setOpen(debugMode) }, [debugMode])
  const working = message.status === 'streaming' || entry.turnProgressAnchor
  const turnStart = entry.turnStartedAt ?? message.createdAt
  const turnEnd = message.endedAt ?? message.lastActivityAt ?? turnStart
  const layout = useMemo(() => messageLayout(message, reasoning), [message, reasoning])
  const streaming = message.status === 'streaming', collapsed = layout.collapsed && !entry.turnContinues && !embedded
  const activeTranscript = layout.visible.some(block => block.type === 'reasoning' ? !block.endedAt : block.type === 'tool' && taskItemStatus(block.item) === 'inProgress')
  // 本地工具执行期间不会有模型流式增量到达，不应据此判定上游网络静默；只有等待或接收模型流式输出时才监测静默超时。
  const executingLocalTool = layout.visible.some(block => block.type === 'tool' && taskItemStatus(block.item) === 'inProgress' && !('streamingInput' in block.item && block.item.streamingInput !== undefined))
  const responding = layout.blocks[layout.blocks.length - 1]?.type === 'text' || (!layout.blocks.length && !!message.content)
  const runPhase: RunStatusPhase = responding ? 'responding' : message.hiddenReasoningStartedAt !== undefined ? 'thinking' : 'waiting'
  const lastStreamActivityAt = message.lastActivityAt ?? message.createdAt
  const completedGoalRounds = message.completedGoalRounds === undefined ? undefined : goalVisibleRounds(message.completedGoalRounds)
  const answer = collapsed ? layout.answer : EMPTY_ANSWER, intermediate = collapsed ? layout.intermediate : layout.visible
  const hasTrajectory = intermediate.length > 0 || entry.turnHistory.length > 0
  const hasSkills = isPromptMessage(message) && !!message.skills?.length
  // 仅含 Skill 的用户消息才订阅会话 Skill 目录，避免目录加载唤醒普通消息重渲染。
  const sessionSkills = useStore(application.composer.store, state => hasSkills ? state.skills.get(message.sessionId)?.items : undefined)
  const resolvedSkills = useMemo(() => hasSkills ? resolveMessageSkills(message.skills, sessionSkills ?? EMPTY_SKILLS, t) : undefined, [hasSkills, message.skills, sessionSkills, t])
  const displayContent = useMemo(() => hasSkills ? ensureInlineSkillGestures(message.content, message.skills) : message.content, [hasSkills, message.content, message.skills])
  const digest = message.promptDigest
  const body = digest && !expanded ? digest.summary : displayContent
  // 有摘要的消息由摘要按钮统一控制折叠，不再叠一层长消息截断。
  const long = !digest && (displayContent.length > 600 || hasMoreThanLines(displayContent, 8))
  // 已发送的引用分成审阅评论、编号批注、文件选区与其余引用四类；批注和选区直接展示所引内容。
  const sent = useMemo(() => { const references = message.references ?? []; return { annotations: numberMessageAnnotations(references), files: fileSelectionReferences(references), others: otherNonMessageReferences(references) } }, [message.references])
  // 定时任务卡与打开聊天卡按整轮（含同轮前置片段）收集 id，流式期间也显示。
  const turnMessages = useMemo(() => [...entry.turnHistory, message], [entry.turnHistory, message])
  // 行情卡片：只有新一轮的回答采集快照；快照先写进会话，失败时卡片照常显示实时行情。
  const captureStockCards = message.stockCardSnapshotVersion === 1 && message.operation === 'turn'
  const saveStockCard = useCallback((snapshot: StockCardSnapshot) => application.stockCards.saveSnapshot(message.sessionId, message.id, snapshot).then(() => true, (error: unknown) => {
    logger.warn('[stock-card] snapshot persistence failed', { messageId: message.id, cardId: snapshot.cardId, error }); return false
  }), [application, message.sessionId, message.id])
  const stockCard = useMemo<MarkdownStockCards>(() => ({ turnId: message.turnId, snapshots: message.stockCardSnapshots, captureEnabled: captureStockCards, onSnapshot: saveStockCard }), [message.turnId, message.stockCardSnapshots, captureStockCards, saveStockCard])
  // 历史消息虚拟化（content-visibility: auto）会阻断内联 MCP App 的几何观测与离屏保活，含 MCP App 的消息跳过虚拟化。
  const hasMcp = layout.blocks.some(block => block.type === 'tool' && block.item.type === 'mcpToolCall')
  const failed = message.status === 'error', stopped = message.status === 'stopped'
  // 上下文压缩紧跟轨迹常显；发送的文件与 MCP App 铺在正文前，有卡片时不再画分割线（卡片自带边框）。
  const compaction = layout.specials.filter(block => block.type === 'tool' && block.item.type === 'contextCompaction')
  const cards = layout.specials.filter(block => !compaction.includes(block))
  const preAnswerCards = cards.length > 0
  const forking = useStore(application.threads.store, state => !!state.forks.get(message.sessionId)?.busy)
  const mainReferences = useStore(application.workspace.drafts.store, state => state.drafts.get(message.sessionId)?.draftReferences)
  // 仅订阅本消息是否处于编辑态与编辑引用数组引用（打字只改 draft.content，references 数组引用不变），避免编辑框按键唤醒全部历史消息。
  const editing = useStore(application.threads.store, state => {
    const current = state.edits.get(message.sessionId)
    return !!current && current.message.id === message.id && current.sourceId === message.sessionId
  })
  const editReferences = useStore(application.threads.store, state => {
    const current = state.edits.get(message.sessionId) ?? [...state.edits.values()].find(item => item.targetId === message.sessionId)
    return current?.draft.references
  })
  const hasEdit = editReferences !== undefined
  const references = hasEdit ? editReferences : mainReferences
  const annotations = useMemo(() => numberMessageAnnotations(references ?? []).filter(annotation => annotation.reference.origin.messageId === message.id), [references, message.id])
  const [element, setElement] = useState<HTMLElement | null>(null)
  const mainActiveAnnotation = useStore(application.composer.store, state => state.annotationRequest?.sessionId === message.sessionId ? state.annotationRequest.referenceId : null)
  const editActiveAnnotation = useStore(application.threads.store, state => state.annotationRequest?.sessionId === message.sessionId ? state.annotationRequest.referenceId : null)
  const activeAnnotation = hasEdit ? editActiveAnnotation : mainActiveAnnotation
  const activeRef = useRef(activeAnnotation); activeRef.current = activeAnnotation
  const hasHighlighted = useRef(false)
  const reference = activeAnnotation ? references?.find(item => item.id === activeAnnotation) : undefined
  const requestedSource = reference?.origin.type === 'message' ? reference.origin.messageId : undefined
  useEffect(() => {
    // 只有来源段落尚未渲染时才展开轨迹，普通激活不改子树，保留既有 marker 节点。
    if (requestedSource !== message.id && !entry.turnHistory.some(item => item.id === requestedSource)) return
    const reference = references?.find(item => item.id === activeAnnotation)
    const segmentId = reference?.origin.type === 'message' ? reference.origin.selection?.segmentId : undefined
    const source = requestedSource === message.id ? element : [...(element?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])].find(node => node.dataset.messageId === requestedSource)
    if (source && [...source.querySelectorAll<HTMLElement>('[data-quote-segment-id]')].some(node => node.dataset.quoteSegmentId === segmentId)) return
    setOpen(true); setExpanded(true)
  }, [requestedSource, activeAnnotation, references, message.id, entry.turnHistory, element])
  // 编辑卡和正文只消费同一 references；无批注且从未画过高亮时跳过 MutationObserver 与整树扫描。
  useEffect(() => {
    if (!element) return
    if (!annotations.length && !hasHighlighted.current) return
    const observer = new MutationObserver(project)
    function project() {
      observer.disconnect()
      const applied = applyMessageAnnotationHighlights(element!, annotations, { interactive: true, activeReferenceId: activeRef.current, markerLabel: annotation => t('chat.quote.openReferenceComment', { number: annotation.number }) })
      hasHighlighted.current = applied > 0
      if (annotations.length) observer.observe(element!, { childList: true, subtree: true })
    }
    project()
    return () => observer.disconnect()
  }, [element, message, annotations, t, messages.locale()])
  useEffect(() => {
    if (!element || (!annotations.length && !hasHighlighted.current)) return
    updateMessageAnnotationActiveState(element, annotations, { activeReferenceId: activeAnnotation, markerLabel: annotation => t('chat.quote.openReferenceComment', { number: annotation.number }) })
  }, [element, annotations, activeAnnotation, t])
  const virtualized = historical && !embedded && !streaming && !entry.turnProgressAnchor && !editing && !annotations.length && !hasMcp
  // 用户输入（含 Goal prompt）：右对齐气泡，时间与操作在悬停时浮在气泡下方，不占版面。
  if (isPromptMessage(message)) return <article ref={setElement} data-message-id={message.id} className={'react-chat-user group relative flex justify-end '+(embedded ? 'py-1.5' : 'pt-4 pb-2')+(virtualized ? ' react-chat-message-historical' : '')}>
    <div className={'relative flex flex-col items-end '+(editing ? 'w-full max-w-full' : 'max-w-(--user-chat-width)')}>
      {/* 附件在编辑时仍留在卡片上方，编辑卡里不再重复列出。 */}
      {!!message.attachments?.length && <AttachmentList className="mb-1.5 justify-end" attachments={message.attachments} />}
      {!editing && (!!message.reviewComments?.length || !!message.references?.length) && <div className="mb-1.5 flex max-w-full flex-col items-end gap-1">
        {!!(message.reviewComments?.length || sent.others.length) && <div className="flex flex-wrap items-center justify-end gap-1">
          {!!message.reviewComments?.length && <ReviewCommentChip comments={message.reviewComments} cwd={cwd} sessionId={message.sessionId} />}
          {sent.others.map(reference => <ReferencePill key={reference.id} reference={reference} />)}
        </div>}
        {!!(sent.annotations.length || sent.files.length) && <div className="flex max-w-full flex-col gap-1.5">
          {!!sent.annotations.length && <SentMessageAnnotations annotations={sent.annotations} />}
          {!!sent.files.length && <SentFileSelections references={sent.files} />}
        </div>}
      </div>}
      {editing ? <MessageEditCard sessionId={message.sessionId} cwd={cwd} /> : displayContent && <div className="user-message-bubble text-chat text-foreground">
        {/* 长消息默认收起：限高与底部渐隐只作用在正文层，展开按钮留在气泡内。 */}
        <div className={'user-message-content text-selectable'+(long && !expanded ? ' user-message-collapsed' : '')}><Markdown source={body} cwd={cwd} messageId={message.id} role="user" trusted stockCards={false} skills={resolvedSkills} /></div>
        {digest ? <Tooltip><TooltipTrigger asChild><button type="button" className="user-message-expand flex w-full items-center gap-1 text-xs text-muted-foreground hover:text-foreground" onClick={() => setExpanded(!expanded)}><IconPrompt className="size-3" aria-hidden="true" />{t('chat.message.promptDigest.badge')}<IconChevronDown className={'size-3 '+(expanded ? 'rotate-180' : '')} aria-hidden="true" /></button></TooltipTrigger><TooltipContent side="top">{t(expanded ? 'chat.message.promptDigest.hideOriginal' : 'chat.message.promptDigest.showOriginal')}</TooltipContent></Tooltip>
          : long && <button type="button" className="user-message-expand flex w-full items-center gap-1 text-xs text-muted-foreground hover:text-foreground" onClick={() => setExpanded(!expanded)}><IconChevronDown className={'size-3 '+(expanded ? 'rotate-180' : '')} aria-hidden="true" />{t(expanded ? 'chat.message.collapse' : 'chat.message.expandAll')}</button>}
      </div>}
      {!editing && !embedded && <div className="absolute right-0 top-full mt-1 hidden items-center justify-end gap-1.5 text-xs text-muted-foreground group-hover:flex">
        <span className="whitespace-nowrap text-2xs text-muted-foreground/70">{formatMessageTime(message.createdAt, messages.locale(), t('time.yesterday'))}</span>
        <CopyButton text={displayContent} />{message.role === 'user' && canEdit !== false && <MessageAction sessionId={message.sessionId} messageId={message.id} kind="edit" shown={canEdit} hasTurnId={!!message.turnId} />}
      </div>}
    </div>
  </article>
  if (message.role === 'system' && message.systemNote?.kind === 'worktreeHandoff') return <HandoffMilestone value={message.systemNote.handoff}/>
  if (message.role === 'system') return <SystemNote message={message} />
  // 段落标识按「这条消息里的第几段正文」，不用 itemId：实时流与历史还原给同一段正文的 itemId 不同，快照要两边都对得上。
  const textBlocks = message.blocks?.filter(block => block.type === 'text') ?? []
  const stockCardScope = (block: (typeof textBlocks)[number]) => 'text-'+textBlocks.indexOf(block)
  return <article ref={setElement} data-message-id={message.id} className={'group min-w-0 space-y-3 '+(embedded ? 'py-1.5' : 'pt-3 pb-2')+(virtualized ? ' react-chat-message-historical' : '')}>
    {/* 计时头与折叠头都放在 min-h-6 的行里，流式与完成态切换时行高不跳。 */}
    {(collapsed && (failed ? entry.turnHistory.length > 0 : hasTrajectory) || entry.turnProgressAnchor) && <div className="flex min-h-6 items-center"><button type="button" className="chat-turn-header" aria-expanded={open} onClick={() => setOpen(!open)}><TurnDurationText start={turnStart} end={turnEnd} working={working} /><IconChevronRight className={'chat-turn-disclosure '+(open ? 'rotate-90 text-foreground' : '')} aria-hidden="true" /></button></div>}
    {failed && collapsed && open && entry.turnHistory.length > 0 && <div className="chat-turn-divider" />}
    {streaming && !collapsed && !embedded && !entry.turnContinues && layout.startedWork && !failed && <><div className="flex min-h-6 items-center"><span className="chat-turn-status"><TurnDurationText start={turnStart} end={turnEnd} working /></span></div><div className="chat-turn-divider" /></>}
    {(!collapsed || open || failed || embedded) && <div className={'space-y-3'+(collapsed && !failed ? ' pt-1' : '')}>{(open || !collapsed || embedded) && entry.turnHistory.length > 0 && <div className="flex flex-col gap-(--conversation-grouped-item-gap)">{entry.turnHistory.map(history => <Message key={history.id} entry={{ message: history, turnHistory: [], turnContinues: false, turnProgressAnchor: false }} cwd={cwd} embedded />)}</div>}<Blocks blocks={failed ? layout.visible : intermediate} streaming={streaming} live={streaming && !collapsed} cwd={cwd} messageId={message.id} sessionId={message.sessionId} stockCard={stockCard} stockCardScope={stockCardScope} /></div>}
    {!failed && collapsed && compaction.length > 0 && <Blocks blocks={compaction} streaming={streaming} cwd={cwd} messageId={message.id} sessionId={message.sessionId} stockCard={stockCard} stockCardScope={stockCardScope} />}
    {!failed && collapsed && hasTrajectory && answer.length > 0 && !preAnswerCards && <div className="chat-turn-divider" />}
    {stopped && !embedded && (!entry.turnContinues || entry.turnProgressAnchor) && <div className="flex min-h-6 items-center gap-1.5 text-chat tabular-nums font-medium text-muted-foreground"><span className="inline-flex items-center gap-1 text-muted-foreground" role="status" aria-live={last ? 'polite' : 'off'} title={t('chat.message.interruptionHint')}><IconPlayerStop className="size-3.5" aria-hidden="true" />{t(message.interruption?.source === 'user' ? 'chat.message.stopped' : message.interruption?.source === 'appRestart' ? 'chat.message.interruptedAfterRestart' : message.interruption?.source === 'autoReviewLimit' ? 'chat.message.interruptedByAutoReview' : message.interruption?.source === 'maxTokens' ? 'chat.message.interruptedByMaxTokens' : 'chat.message.interrupted')}</span></div>}
    {message.retryState?.status === 'retrying' && !stopped && <ChatRetryStatus state={message.retryState} />}
    {!failed && collapsed && cards.length > 0 && <Blocks blocks={cards} streaming={streaming} cwd={cwd} messageId={message.id} sessionId={message.sessionId} stockCard={stockCard} stockCardScope={stockCardScope} />}
    {!failed && answer.map(block => { const segment = 'text:'+(block.itemId ?? message.blocks?.indexOf(block)); return <Markdown key={segment} source={block.text} cwd={cwd} messageId={message.id} role="assistant" segment={segment} stockCard={stockCard} stockCardScope={stockCardScope(block)} streaming={streaming} /> })}
    {!layout.blocks.length && message.content && !failed && <Markdown source={message.content} cwd={cwd} messageId={message.id} role="assistant" stockCard={stockCard} stockCardScope="content" streaming={streaming} />}
    {failed && !layout.blocks.some(block => block.type === 'error') && <ErrorCard error={message.error ?? chatErrorOf(message.content ?? '')} retryCount={message.retryState?.attempt} sessionId={message.sessionId} />}
    {streaming && message.retryState?.status !== 'retrying' && (!activeTranscript || !executingLocalTool) && (
      <RunStatus phase={runPhase} phaseStartedAt={runPhase === 'thinking' ? message.hiddenReasoningStartedAt : undefined} lastActivityAt={lastStreamActivityAt} onlyWhenStalled={activeTranscript} />
    )}
    {!embedded && <AnswerCards messages={turnMessages} />}
    {!streaming && !embedded && <Outputs message={message} cwd={cwd} />}
    {/* 复制与分叉只在最后一条、目标完成或分叉中常显，其余悬停才出现；模型与用量、完成时间始终悬停显现。 */}
    {!streaming && !entry.turnContinues && !embedded && <div className="flex items-center gap-1.5 pt-1">
      <div className={'flex items-center gap-1 text-muted-foreground'+(last || message.completedGoalRounds !== undefined || forking ? '' : ' invisible group-hover:visible')}><AssistantCopyButton answer={answer} content={message.content} />{canFork !== false && <MessageAction sessionId={message.sessionId} messageId={message.id} kind="fork" shown={canFork} hasTurnId={!!message.turnId} />}{message.turnUsage && <TurnUsageButton sessionId={message.sessionId} usage={message.turnUsage} />}</div>
      {completedGoalRounds !== undefined && <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground"><span aria-hidden="true">|</span><span className="tabular-nums">{completedGoalRounds !== null ? t('chat.goal.completedSummary', { count: n(completedGoalRounds) }, completedGoalRounds) : t('chat.goal.completed')}</span></span>}
      <span className="invisible text-2xs text-muted-foreground/60 group-hover:visible">{formatMessageTime(message.endedAt ?? message.createdAt, messages.locale(), t('time.yesterday'))}</span>
    </div>}
  </article>
})

/** 重试状态：原因取稳定错误码的本地化标题，宿主的「Reconnecting…」类文案不直接展示。 */
function ChatRetryStatus({ state }: { state: ChatRetryState }) {
  const { t } = useCoreMessages()
  const attempt = state.attempt ? t(state.maxAttempts ? 'chat.message.retryAttemptOf' : 'chat.message.retryAttempt', { attempt: state.attempt, maxAttempts: state.maxAttempts }) : ''
  return <div className="flex min-h-7 items-start gap-1.5 text-sm text-muted-foreground" role="status" aria-live="polite" aria-atomic="true">
    <IconLoader2 className="mt-0.5 size-4 shrink-0 animate-spin text-primary motion-reduce:animate-none" aria-hidden="true" />
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center gap-1.5"><span className="font-medium text-foreground">{t('chat.message.retrying')}</span>{attempt && <><span aria-hidden="true">·</span><span className="text-xs tabular-nums">{attempt}</span></>}</div>
      <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{t('chat.message.retryReason', { reason: t(chatErrorTitleKey(state.error)) })}</p>
    </div>
  </div>
}

/** 真实无新流式数据静默超过 90 秒后才提示可能存在网络或上游服务异常。 */
const STREAM_IDLE_SLOW_MS = 90_000
type RunStatusPhase = 'waiting' | 'thinking' | 'responding'

/** 生成中指示器（扫光文字）：阶段计时与静默检测分离，只有真实无新流式数据达到 90 秒才提示检查网络/上游。 */
function RunStatus({ phase, phaseStartedAt, lastActivityAt, onlyWhenStalled = false }: {
  phase: RunStatusPhase
  phaseStartedAt?: number
  lastActivityAt: number
  onlyWhenStalled?: boolean
}) {
  const scope = useCoreMessages(), { t } = scope
  const [start, setStart] = useState(() => phaseStartedAt ?? Date.now())
  useEffect(() => { setStart(phaseStartedAt ?? Date.now()) }, [phase, phaseStartedAt])
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const idleElapsed = Math.max(0, now - lastActivityAt)
  const stalled = idleElapsed >= STREAM_IDLE_SLOW_MS
  if (onlyWhenStalled && !stalled) return null
  const phaseElapsed = Math.max(0, now - start)
  const duration = formatDuration(phaseElapsed, scope.locale())
  const label = stalled ? 'chat.message.waitingResponseSlow'
    : phase === 'responding' ? phaseElapsed >= DURATION_VISIBLE_MS ? 'chat.message.respondingWithDuration' : 'chat.message.responding'
    : phase === 'thinking' ? phaseElapsed >= DURATION_VISIBLE_MS ? 'chat.message.thinkingWithDuration' : 'chat.message.thinking'
    : phaseElapsed >= DURATION_VISIBLE_MS ? 'chat.message.waitingResponseWithDuration' : 'chat.message.waitingResponse'
  return <div role="status" className="generating-indicator">{t(label, { duration })}</div>
}
