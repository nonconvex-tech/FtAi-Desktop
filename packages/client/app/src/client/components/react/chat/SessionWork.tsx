import { useEffect, useState, type MouseEvent } from 'react'
import { IconChevronRight, IconRobotFace, IconTerminal2 } from '@tabler/icons-react'
import { formatDuration } from '@/composables/react/chat-presentation'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import { useSessionWork } from '@/composables/react/useSessionWork'
import { activeJob, canStopJob, groupTasks, sameJob, summarizeTasks, unfinished, type JobTarget } from '@/lib/session-work'
import { cn } from '@/lib/utils'
import { chatSummaryVisible } from '@/stores/react/chat-summary'
import type { WorkState } from '@/stores/react/session-work'
import type { WorkTask } from '@/types/session-work'
import { EmptyState } from '../ui/EmptyState'
import { Notice } from '../ui/Notice'
import { Spinner } from '../ui/Spinner'
import { StopJobs, WorkFeedback, WorkMenu, reasonLabel, taskModel, usage } from './WorkActions'
import { STATUS_CHEVRON, STATUS_DETAIL, STATUS_ICON, STATUS_ROW, STATUS_ROW_BUTTON, STATUS_TITLE } from './composer-status'

/** 已结束的组和命令仍可从摘要查看。全组暂停、失败或被阻塞时保留状态栏的处理入口。 */
export function showWorkStatus({ connection, snapshot, busy, feedback }: WorkState, hasHistory: boolean) {
  if (connection === 'offline') return !!(snapshot?.tasks.length || snapshot?.jobs.length || hasHistory || busy || feedback)
  return !!(busy || feedback || snapshot?.tasks.some(unfinished) || snapshot?.jobs.some(activeJob) ||
    ((snapshot?.paused || snapshot?.blocked) && (snapshot.tasks.length || snapshot.jobs.length)))
}

/** 输入框上方只显示进度和快捷菜单。定位到当前聊天列的摘要，不重复渲染第二份清单。 */
export function WorkStatusRow({ sessionId, work }: { sessionId: string; work: WorkState }) {
  const scope = useCoreMessages(), { t, n } = scope, summary = useOptionalShell()?.chatSummary
  const { snapshot } = work, offline = work.connection === 'offline'
  const tasks = groupTasks(snapshot?.tasks ?? []).filter(group => group.some(unfinished)).flat()
  const commands = snapshot?.jobs.filter(activeJob) ?? []
  const { completed, attention } = summarizeTasks(tasks)
  const agentsFirst = !!tasks.length || (!commands.length && !snapshot?.jobs.length)
  const title = t(agentsFirst ? 'chat.summary.subAgents' : 'chat.subAgent.work.jobs')
  const parent = snapshot?.paused || snapshot?.stopped ? t('chat.subAgent.work.retained') : snapshot?.blocked ? t('chat.subAgent.work.blocked') : undefined
  const reasons = new Map<string, number>()
  for (const task of tasks) {
    if (!task.reason || !unfinished(task)) continue
    const text = task.reason === 'INTERRUPTED' && task.stoppedBy === 'replacement'
      ? t('chat.subAgent.work.replacement') : reasonLabel(scope, task.reason)
    reasons.set(text, (reasons.get(text) ?? 0) + 1)
  }
  const counts = [
    attention && t('chat.subAgent.work.attention', { count: n(attention) }, attention),
    tasks.length > attention && t('chat.subAgent.work.progress', { done: n(completed), total: n(tasks.length) }),
    commands.length && t(agentsFirst ? 'chat.subAgent.work.activeCommands' : 'chat.subAgent.work.jobCount', { count: n(commands.length) }, commands.length),
  ].filter(Boolean)
  const detail = offline ? t('chat.subAgent.work.offline') : [...counts, parent].filter(Boolean).join(' · ')
  const hint = offline ? detail : [detail, ...[...reasons].map(([reason, count]) => t('chat.subAgent.work.reasonCount', { reason, count: n(count) }, count))].join(' · ')
  function reveal(event: MouseEvent<HTMLButtonElement>) {
    if (!summary) return
    const pane = event.currentTarget.closest('[data-chat-main]')
    if (!chatSummaryVisible(summary.store.getState())) summary.toggle()
    // 摘要可能刚刚挂载。限定原聊天列和会话，避免切换对话后把焦点带到另一会话。
    requestAnimationFrame(() => {
      if (pane?.getAttribute('data-chat-session') !== sessionId) return
      const row = pane.querySelector<HTMLElement>(`[data-work-row="${agentsFirst ? 'agent' : 'job'}"] button`)
      row?.focus({ preventScroll: true })
      row?.scrollIntoView({ block: 'nearest' })
    })
  }
  return <section className="flex min-h-0 flex-col overflow-y-auto overscroll-contain">
    {!!(tasks.length || commands.length || parent || offline) && <div className={cn(STATUS_ROW, 'gap-1')}>
      <button type="button" className={cn(STATUS_ROW_BUTTON, 'flex min-w-0 flex-1 items-center gap-2')} title={hint} onClick={reveal} disabled={!summary}>
        {agentsFirst ? <IconRobotFace className={STATUS_ICON} /> : <IconTerminal2 className={STATUS_ICON} />}
        <span className={STATUS_TITLE}>{title}</span>
        <span className={cn(STATUS_DETAIL, 'flex-1 tabular-nums')}>{detail}</span>
        {summary && <IconChevronRight className={STATUS_CHEVRON} />}
      </button>
      <WorkMenu scope="session" sessionId={sessionId} />
    </div>}
    <WorkFeedback sessionId={sessionId} work={work} />
  </section>
}

/** 详情只跟随点开的这一次命令。宿主重启或会话接替后，禁止按复用的编号回退到另一条命令。 */
export function JobDetail({ sessionId, target }: { sessionId: string; target: JobTarget }) {
  const { t, n } = useCoreMessages(), work = useSessionWork(sessionId)
  if (!work || work.connection === 'readonly') return <EmptyState title={t('chat.subAgent.work.readOnly')} />
  if (work.connection === 'loading') return <div className="m-auto"><Spinner size="md" label={t('common.loading')} /></div>
  const snapshot = work.snapshot, job = snapshot?.jobs.find(item => sameJob(item, target))
  if (work.connection === 'offline') return <div className="p-3"><Notice tone="warning" title={t('chat.subAgent.work.offline')} /></div>
  if (!snapshot || !job) return <EmptyState title={t('chat.subAgent.work.jobUnavailable')} />
  const owner = job.owner === sessionId ? t('chat.subAgent.work.main') : snapshot.tasks.find(task => task.id === job.owner)?.label || job.owner
  return <section className="flex min-h-0 min-w-0 flex-1 flex-col">
    <header className="shrink-0 space-y-1 border-b border-border/60 px-3 py-2">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate" title={owner}>{t('chat.subAgent.work.owner', { owner })}</span>
        <span className="shrink-0">{t('chat.subAgent.work.jobStatus.' + job.status)}{job.exitCode != null && <> · {t('chat.subAgent.work.exit', { code: n(job.exitCode) })}</>}</span>
        {canStopJob(sessionId, snapshot, job) && <StopJobs sessionId={sessionId} jobs={[job]} />}
      </div>
      <code className="text-selectable block max-h-32 overflow-y-auto wrap-anywhere whitespace-pre-wrap text-sm">{job.label || job.kind}</code>
      <WorkFeedback sessionId={sessionId} work={work} />
    </header>
    {job.output ? <div className="min-h-0 flex-1 overflow-auto p-3">
      <h3 className="mb-2 text-xs text-muted-foreground">{t('chat.subAgent.work.jobOutput')}</h3>
      <pre className="text-selectable wrap-anywhere whitespace-pre-wrap text-xs">{job.output}</pre>
    </div> : <EmptyState title={t(activeJob(job) ? 'chat.subAgent.work.jobPending' : 'chat.subAgent.work.jobEmpty')} />}
  </section>
}

function TaskDuration({ task }: { task: WorkTask }) {
  const { locale } = useCoreMessages(), [now, setNow] = useState(Date.now)
  const running = task.endedAt == null && (task.state === 'running' || task.state === 'waiting')
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running, task.runId])
  if (!running && task.endedAt == null) return null
  return <> · {formatDuration((task.endedAt ?? now) - task.startedAt, locale())}</>
}

/** 详情固定在子会话记录上方，滚动记录或自动跟随末尾时仍能操作。 */
export function TaskDetail({ sessionId, task, work }: { sessionId: string; task?: WorkTask; work: WorkState }) {
  const scope = useCoreMessages(), { t, n } = scope
  if (work.connection === 'offline') return <Notice tone="warning" title={t('chat.subAgent.work.offline')} />
  if (work.connection === 'readonly') return <p className="px-3 py-1 text-xs text-muted-foreground">{t('chat.subAgent.work.readOnly')}</p>
  if (!task) return null
  const by = task.stoppedBy && ['user', 'parent', 'replacement'].includes(task.stoppedBy) ? t('chat.subAgent.work.stoppedBy.' + task.stoppedBy) : undefined
  const detail = [by, task.reason && reasonLabel(scope, task.reason)].filter(Boolean).join(' · ')
  const groups = groupTasks(work.snapshot?.tasks ?? []), index = groups.findIndex(group => group[0]?.groupId === task.groupId)
  return <div className="max-h-48 shrink-0 space-y-1 overflow-y-auto border-b border-border/60 px-3 py-2">
    <div className="flex min-w-0 items-start gap-1">
      <div className="min-w-0 flex-1 text-selectable wrap-anywhere text-xs text-muted-foreground">
        {detail && <p>{detail}</p>}
        <p className="tabular-nums">{taskModel(scope, task)} · {usage(scope, task.tokens)}<TaskDuration key={task.runId} task={task} /></p>
        {index >= 0 && <p>{t('chat.subAgent.work.group', { index: n(index + 1) })} · {usage(scope, summarizeTasks(groups[index]!).tokens)}</p>}
        {task.cwd && <p className="font-mono">{task.cwd}</p>}
        {!task.controllable && <p>{t('chat.subAgent.work.historical')}</p>}
      </div>
      <WorkMenu scope="task" sessionId={sessionId} tasks={[task]} />
    </div>
    <WorkFeedback sessionId={sessionId} work={work} />
  </div>
}
