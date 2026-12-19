import { createElement, useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import {
  IconChevronUp,
  IconDots,
  IconEye,
  IconFolder,
  IconGitCompare,
  IconListDetails,
  IconPlayerPlay,
  IconPlayerStopFilled,
  IconRobotFace,
  IconRotateClockwise,
  IconTerminal2,
} from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useShell } from '@/composables/react/useShell'
import { chatSummaryVisible, chatSummaryWorkspaceTitle } from '@/stores/react/chat-summary'
import { CHAT_SUMMARY_ROWS, mergeSessionArtifacts, orderSubAgents, sessionTurnOutputs, turnOutputsKey, type SessionSubAgent } from '@/lib/chat-summary-items'
import { isSidebarPreviewArtifactKind, type GeneratedArtifactCandidate } from '@/lib/generated-artifacts'
import type { BackgroundJobSummary, SubAgentStatus } from '@/services/sub-agent.service'
import type { Session } from '@/types'
import { cn } from '@/lib/utils'
import { Button } from '../ui/Button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/DropdownMenu'
import { Spinner } from '../ui/Spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { ARTIFACT_ICONS, ArtifactOpenMenu } from './ArtifactOpen'
import { ChatSummaryRow, ChatSummaryRowButton, ChatSummarySection } from './ChatSummaryParts'
import { useOpenSubAgent, useSessionBackground, useSessionSubAgents } from './SubAgent'
import { useChatFeatures } from './context'

/** 顶栏的开关，按下态表示卡片正在显示。 */
export function ChatSummaryToggle() {
  const { chatSummary } = useShell(), { t } = useCoreMessages()
  const visible = useStore(chatSummary.store, chatSummaryVisible)
  const label = t(visible ? 'chat.summary.hide' : 'chat.summary.show')
  return <Tooltip>
    <TooltipTrigger asChild>
      <Button variant="ghost" size="icon-sm" className="page-toolbar-button" data-chat-summary-toggle aria-label={label} aria-pressed={visible} onClick={chatSummary.toggle}>
        <IconListDetails />
      </Button>
    </TooltipTrigger>
    <TooltipContent side="bottom">{label}</TooltipContent>
  </Tooltip>
}

/** 「变更」的文件数，没有这一行时为 null。数字不跟随每次文件变化：一轮结束和窗口焦点变化时重新统计，运行中保留上次的结果。 */
function useChangedFiles(session: Session) {
  const app = useApplication(), shell = useShell()
  const running = useStore(app.chat.store, state => !!state.sessions.get(session.id)?.running)
  const focused = useStore(shell.windowChrome.store, state => state.focused)
  const [count, setCount] = useState<number | null>(null)
  const cwd = session.cwd
  useEffect(() => {
    if (!cwd || running) return
    let stale = false
    void shell.chatSummary.changedFiles(cwd).then(next => { if (!stale) setCount(next) }, () => { if (!stale) setCount(null) })
    return () => { stale = true }
  }, [shell, cwd, running, focused])
  return session.archived ? null : count
}

/** 工作区名、「变更」与「文件」：「变更」打开审阅，「文件」打开右栏文件页的目录树。已归档的对话打不开这两页，不给这两行。 */
function WorkspaceSection({ session }: { session: Session }) {
  const { workspace } = useApplication(), shell = useShell(), { t, n } = useCoreMessages()
  const projectName = useStore(workspace.store, state => state.projects.find(project => project.id === session.projectId)?.name)
  const count = useChangedFiles(session)
  const title = chatSummaryWorkspaceTitle(session, projectName, count !== null)
  if (title === null) return null
  return <ChatSummarySection title={title}>
    {count !== null && <ChatSummaryRow icon={IconGitCompare} label={t('chat.summary.changes')} meta={count > 0 ? t('chat.summary.changedFiles', { count: n(count) }, count) : undefined} onClick={() => { shell.panels.openReview(session.id) }} />}
    {!session.archived && <ChatSummaryRow icon={IconFolder} label={t('chat.summary.files')} onClick={() => { shell.panels.openFile('', session.id) }} />}
  </ChatSummarySection>
}

/** 区块末尾的「查看全部」与「收起」：子 Agent与产出的每一行就是全部内容，没有更多详情，所以在卡片里展开，不另开右栏。 */
function ExpandRow({ expanded, onToggle }: { expanded: boolean; onToggle(): void }) {
  const { t } = useCoreMessages()
  return <ChatSummaryRowButton icon={expanded ? IconChevronUp : IconDots} label={t(expanded ? 'chat.summary.showLess' : 'chat.summary.showAll')} aria-expanded={expanded} onClick={onToggle} />
}

/** 去掉常见的 shell 包装外壳，让摘要栏命令标题一眼可读；完整原命令仍保留在原生 title 中。 */
function compactJobLabel(raw: string): string {
  const trimmed = raw.trim()
  const stripped = trimmed.replace(/^(?:\/[^\s]+\/)?(?:bash|zsh|sh|pwsh|powershell)(?:\.exe)?\s+(?:-[a-z]*c|-Command)\s+/i, '')
  if (stripped.length >= 2 && ((stripped.startsWith('"') && stripped.endsWith('"')) || (stripped.startsWith("'") && stripped.endsWith("'")))) {
    return stripped.slice(1, -1).trim() || trimmed
  }
  return stripped || trimmed
}

/** 摘要栏单条子 Agent 行：状态紧贴右侧；运行中/失败/已停止（且未归档）在悬浮时原位切换为 `…` 菜单。 */
function SubAgentSummaryRow({
  session,
  agent,
  status,
  onOpen,
}: {
  session: Session
  agent: SessionSubAgent
  status: SubAgentStatus
  onOpen(): void
}) {
  const app = useApplication(), { t } = useCoreMessages()
  const [menuOpen, setMenuOpen] = useState(false)
  const busy = useStore(app.subAgents.store, state => state.busyKeys.has(`agent:${agent.sessionId}`))
  const name = agent.label || t('sidePanel.tabs.subAgent')
  const metaText = t('chat.subAgent.status.' + status)
  const canStop = !session.archived && status === 'running'
  const canResume = !session.archived && (status === 'failed' || status === 'stopped')

  // 已完成或已归档的子 Agent 无管理动作，整行直接打开查看，不展示空菜单。
  if (!canStop && !canResume) {
    return <ChatSummaryRow
      icon={IconRobotFace}
      label={name}
      meta={metaText}
      title={t('chat.subAgent.openSession', { name })}
      onClick={onOpen}
    />
  }

  const handleStop = () => {
    void app.subAgents.stop(session.id, agent.sessionId).catch(() => {
      app.foundation.notices.showNotice('error', t('chat.subAgent.actions.stopFailed'))
    })
  }

  const handleResume = () => {
    void app.subAgents.resume(session.id, [agent.sessionId]).then(outcomes => {
      const failed = outcomes.find(item => item.status === 'failed')
      if (failed) app.foundation.notices.showNotice('error', failed.error || t('chat.subAgent.actions.resumeError'))
    }).catch(() => {
      app.foundation.notices.showNotice('error', t('chat.subAgent.actions.resumeError'))
    })
  }

  return <div
    className="chat-summary-row-swap"
    data-subagent-summary-row={agent.sessionId}
    data-menu-open={menuOpen ? 'true' : undefined}
    data-busy={busy ? 'true' : undefined}
  >
    <button
      type="button"
      className="chat-summary-row focus-ring min-w-0 flex-1 text-left"
      title={t('chat.subAgent.openSession', { name })}
      onClick={onOpen}
    >
      <IconRobotFace className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="chat-summary-row-label">{name}</span>
      <span className={cn('chat-summary-row-swap-meta shrink-0 text-xs tabular-nums', status === 'failed' ? 'text-destructive' : 'text-muted-foreground')}>
        {metaText}
      </span>
    </button>
    <div className="chat-summary-row-swap-action">
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            className="icon-button-tertiary"
            data-subagent-row-menu={agent.sessionId}
            aria-label={t('chat.subAgent.actions.more')}
            disabled={busy}
          >
            {busy ? <Spinner /> : <IconDots />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-36">
          {canStop && <DropdownMenuItem onSelect={handleStop}>
            <IconPlayerStopFilled className="size-3.5" aria-hidden="true" />
            <span>{t('chat.subAgent.actions.stop')}</span>
          </DropdownMenuItem>}
          {canResume && <DropdownMenuItem onSelect={handleResume}>
            <IconPlayerPlay className="size-3.5" aria-hidden="true" />
            <span>{t('chat.subAgent.actions.resume')}</span>
          </DropdownMenuItem>}
          <DropdownMenuItem onSelect={onOpen}>
            <IconEye className="size-3.5" aria-hidden="true" />
            <span>{t('chat.subAgent.actions.open')}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  </div>
}

/**
 * 这次对话派出的子 Agent：进行中的在前，各自新派出的在前；点一行打开它的会话。状态与轨迹里的委派行共用订阅。
 * 头部仅在存在运行中或失败子 Agent 时显示对应的轻量批量按钮，普通对话零渲染。
 */
function SubAgentsSection({ session }: { session: Session }) {
  const app = useApplication(), { t, n } = useCoreMessages(), open = useOpenSubAgent(), { agents, status } = useSessionSubAgents(session.id)
  const [expanded, setExpanded] = useState(false)
  const stoppingAll = useStore(app.subAgents.store, state => state.busyKeys.has(`stopAll:${session.id}`))
  const resumingAll = useStore(app.subAgents.store, state => state.busyKeys.has(`resumeAll:${session.id}`))
  if (!agents.length) return null
  const ordered = orderSubAgents(agents, id => status(id) === 'running')
  const hasRunning = !session.archived && agents.some(agent => status(agent.sessionId) === 'running')
  const failedIds = session.archived ? [] : agents.filter(agent => status(agent.sessionId) === 'failed').map(agent => agent.sessionId)

  const handleStopAll = () => {
    void app.subAgents.stopAll(session.id).catch(() => {
      app.foundation.notices.showNotice('error', t('chat.subAgent.actions.stopFailed'))
    })
  }

  const handleResumeFailed = () => {
    void app.subAgents.resume(session.id, failedIds).then(outcomes => {
      const failedCount = outcomes.filter(item => item.status === 'failed').length
      const resumedCount = outcomes.filter(item => item.status === 'resumed').length
      if (failedCount > 0 && resumedCount > 0) {
        app.foundation.notices.showNotice('error', t('chat.subAgent.actions.resumePartial', { resumed: n(resumedCount), failed: n(failedCount) }))
      } else if (failedCount > 0) {
        app.foundation.notices.showNotice('error', outcomes.find(item => item.status === 'failed')?.error || t('chat.subAgent.actions.resumeError'))
      }
    }).catch(() => {
      app.foundation.notices.showNotice('error', t('chat.subAgent.actions.resumeError'))
    })
  }

  const headerAction = (hasRunning || failedIds.length > 0) ? <span className="flex items-center gap-0.5">
    {failedIds.length > 0 && <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          className="icon-button-tertiary"
          data-summary-resume-failed-subagents
          aria-label={t('chat.subAgent.actions.resumeFailed')}
          disabled={resumingAll}
          onClick={handleResumeFailed}
        >
          {resumingAll ? <Spinner /> : <IconRotateClockwise className="size-3.5" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{t('chat.subAgent.actions.resumeFailed')}</TooltipContent>
    </Tooltip>}
    {hasRunning && <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          className="icon-button-tertiary"
          data-summary-stop-all-subagents
          aria-label={t('chat.subAgent.actions.stopAll')}
          disabled={stoppingAll}
          onClick={handleStopAll}
        >
          {stoppingAll ? <Spinner /> : <IconPlayerStopFilled className="size-3" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{t('chat.subAgent.actions.stopAll')}</TooltipContent>
    </Tooltip>}
  </span> : undefined

  return <ChatSummarySection title={t('chat.summary.subAgents')} count={n(agents.length)} action={headerAction}>
    {(expanded ? ordered : ordered.slice(0, CHAT_SUMMARY_ROWS)).map(agent => {
      const name = agent.label || t('sidePanel.tabs.subAgent')
      return <SubAgentSummaryRow
        key={agent.sessionId}
        session={session}
        agent={agent}
        status={status(agent.sessionId)}
        onOpen={() => open({ sessionId: agent.sessionId, label: name, cwd: session.cwd ?? '' })}
      />
    })}
    {ordered.length > CHAT_SUMMARY_ROWS && <ExpandRow expanded={expanded} onToggle={() => setExpanded(!expanded)} />}
  </ChatSummarySection>
}

/** 单条运行中后台命令：右侧紧贴「运行中」，悬浮原位切换为单条「停止」图标按钮；命令结束后即从列表移除。 */
function BackgroundJobRow({ sessionId, job }: { sessionId: string; job: BackgroundJobSummary }) {
  const app = useApplication(), { t } = useCoreMessages()
  const busy = useStore(app.subAgents.store, state => state.busyKeys.has(`job:${job.id}`))
  const label = compactJobLabel(job.label)
  const handleKill = () => {
    void app.subAgents.killJob(sessionId, job.id).catch(() => {
      app.foundation.notices.showNotice('error', t('chat.subAgent.actions.stopJobFailed'))
    })
  }
  return <div className="chat-summary-row-swap" data-background-job-row={job.id} data-busy={busy ? 'true' : undefined}>
    <div className="chat-summary-row min-w-0 flex-1" title={job.label}>
      <IconTerminal2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="chat-summary-row-label">{label}</span>
      <span className="chat-summary-row-swap-meta shrink-0 text-xs tabular-nums text-muted-foreground">
        {t('chat.summary.commandRunning')}
      </span>
    </div>
    <div className="chat-summary-row-swap-action">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            className="icon-button-tertiary"
            data-background-job-stop={job.id}
            aria-label={t('chat.summary.stopCommand')}
            disabled={busy}
            onClick={handleKill}
          >
            {busy ? <Spinner /> : <IconPlayerStopFilled className="size-3" />}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="left">{t('chat.summary.stopCommand')}</TooltipContent>
      </Tooltip>
    </div>
  </div>
}

/**
 * 正在运行的后台命令：无运行中命令时不渲染（普通对话零占位），命令结束后立即移除，不做多选也不建独立 Tab。
 */
function BackgroundJobsSection({ session }: { session: Session }) {
  const app = useApplication(), { t, n } = useCoreMessages()
  const background = useSessionBackground(session.id, !session.archived)
  const killingAll = useStore(app.subAgents.store, state => state.busyKeys.has(`killAllJobs:${session.id}`))
  const jobs = background.runningJobs
  if (session.archived || !jobs.length) return null

  const handleKillAll = () => {
    void app.subAgents.killAllJobs(session.id).catch(() => {
      app.foundation.notices.showNotice('error', t('chat.subAgent.actions.stopJobFailed'))
    })
  }

  const headerAction = jobs.length > 1 ? <Tooltip>
    <TooltipTrigger asChild>
      <Button
        variant="ghost"
        size="icon-xs"
        className="icon-button-tertiary"
        data-summary-stop-all-jobs
        aria-label={t('chat.summary.stopAllCommands')}
        disabled={killingAll}
        onClick={handleKillAll}
      >
        {killingAll ? <Spinner /> : <IconPlayerStopFilled className="size-3" />}
      </Button>
    </TooltipTrigger>
    <TooltipContent side="bottom">{t('chat.summary.stopAllCommands')}</TooltipContent>
  </Tooltip> : undefined

  return <ChatSummarySection title={t('chat.summary.backgroundCommands')} count={n(jobs.length)} action={headerAction}>
    {jobs.map(job => <BackgroundJobRow key={job.id} sessionId={session.id} job={job} />)}
  </ChatSummarySection>
}

/**
 * 这次对话的产出：回复下方各轮产物卡的合集，收录与打开方式都同产物卡（lib/generated-artifacts）。新的一轮在前，同一个文件只列一次；
 * 已删除的文件同产物卡一样不列。网站与文档点开「打开方式」菜单，其余文件在右栏的文件页打开；打不开时提示，不留在卡片上。
 */
function OutputsSection({ session }: { session: Session }) {
  const app = useApplication(), { t, n } = useCoreMessages()
  const key = useStore(app.workspace.messages.store, state => turnOutputsKey(sessionTurnOutputs(state.messages.get(session.id) ?? [])))
  const [artifacts, setArtifacts] = useState<(GeneratedArtifactCandidate & { title: string })[]>([])
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    let active = true
    const sources = sessionTurnOutputs(app.workspace.messages.get(session.id))
    // 每轮各自统计、各自缓存（同产物卡），一轮读不到时只少这一轮
    void Promise.all(sources.map(source => app.content.artifacts(source.summary, source.presented).catch(() => [])))
      .then(turns => { if (active) setArtifacts(mergeSessionArtifacts(turns)) })
    return () => { active = false }
  }, [app, session.id, key])
  if (!artifacts.length) return null
  const failed = (messageKey: string) => app.foundation.notices.showNotice('error', t(messageKey))
  return <ChatSummarySection title={t('chat.summary.outputs')} count={n(artifacts.length)}>
    {(expanded ? artifacts : artifacts.slice(0, CHAT_SUMMARY_ROWS)).map(artifact => {
      const icon = ARTIFACT_ICONS[artifact.kind]
      if (isSidebarPreviewArtifactKind(artifact.kind)) return <ChatSummaryRow key={artifact.path} icon={icon} label={artifact.title} title={artifact.path} onClick={() => { void app.content.previewFile(artifact.path, session.id) }} />
      return <ArtifactOpenMenu key={artifact.path} artifact={artifact} ownerId={session.id} align="start" onOpened={() => {}} onFailed={failed}>
        <ChatSummaryRowButton icon={icon} label={artifact.title} title={artifact.path} />
      </ArtifactOpenMenu>
    })}
    {artifacts.length > CHAT_SUMMARY_ROWS && <ExpandRow expanded={expanded} onToggle={() => setExpanded(!expanded)} />}
  </ChatSummarySection>
}

/** 应用自己的区块依次是工作区、子 Agent、运行中后台命令与产出，插件的区块按注册顺序排在它们之后；区块没有内容时自己返回 null。换会话时整张重建（调用方按会话 id 给 key），不留上一个会话的状态。 */
export function ChatSummaryCard({ session }: { session: Session }) {
  const { chatSummary } = useShell(), { t } = useCoreMessages(), host = useChatFeatures()
  const registrations = useStore(host.registry.store, state => state.registrations)
  const peek = useStore(chatSummary.store, state => state.peek)
  const card = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!peek) return
    const pointer = (event: PointerEvent) => {
      const target = event.target as Element | null
      // 点开关由开关自己收起；点卡片内弹出的 Radix 菜单（portal 在 body 下）不收起 peek 卡片
      if (!card.current?.contains(target) && !target?.closest?.('[data-chat-summary-toggle],[data-radix-popper-content-wrapper]')) chatSummary.closePeek()
    }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.isComposing) chatSummary.closePeek() }
    document.addEventListener('pointerdown', pointer, true)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', pointer, true); document.removeEventListener('keydown', key) }
  }, [chatSummary, peek])
  return <aside ref={card} className="chat-summary-card" aria-label={t('chat.summary.label')}>
    <WorkspaceSection session={session} />
    <SubAgentsSection session={session} />
    <BackgroundJobsSection session={session} />
    <OutputsSection session={session} />
    {registrations.flatMap(({ feature, serial }) => feature.chatSummary ? [createElement(feature.chatSummary, { key: serial, sessionId: session.id })] : [])}
  </aside>
}
