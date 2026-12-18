import { useEffect, useState } from 'react'
import { IconChevronDown, IconLayoutSidebarRight, IconRobotFace, IconTerminal2 } from '@tabler/icons-react'
import type { MessageScope } from '@/i18n/react'
import { formatDuration } from '@/composables/react/chat-presentation'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import { useSessionWork } from '@/composables/react/useSessionWork'
import { activeJob, canActOnTask, groupTasks, summarizeTasks, unfinished } from '@/lib/session-work'
import { cn } from '@/lib/utils'
import type { WorkState } from '@/stores/react/session-work'
import type { WorkJob, WorkSnapshot, WorkTask } from '@/types/session-work'
import { Button } from '../ui/Button'
import { Checkbox } from '../ui/Checkbox'
import { EmptyState } from '../ui/EmptyState'
import { Notice } from '../ui/Notice'
import { Spinner } from '../ui/Spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { useOpenSubAgent } from './SubAgent'
import { StopJob, WorkFeedback, WorkMenu, reasonLabel, taskModel, taskStatus } from './WorkActions'
import { STATUS_CHEVRON, STATUS_DETAIL, STATUS_ICON, STATUS_ROW, STATUS_ROW_BUTTON, STATUS_TITLE } from './composer-status'

function usage({ t, n }: MessageScope, tokens?: number) {
  return tokens == null ? t('chat.subAgent.work.unknownTokens') : t('chat.subAgent.work.tokens', { count: n(tokens) }, tokens)
}
function progress({ t, n }: MessageScope, tasks: WorkTask[]) {
  const { completed, running, attention } = summarizeTasks(tasks)
  const detail = t('chat.subAgent.work.progress', { done: n(completed), total: n(tasks.length), running: n(running) })
  return attention ? `${t('chat.subAgent.work.attention', { count: n(attention) }, attention)} · ${detail}` : detail
}
function reasonCounts(scope: MessageScope, tasks: WorkTask[]) {
  const counts = new Map<string, number>()
  for (const task of tasks) {
    if (!task.reason || !unfinished(task)) continue
    const text = task.reason === 'INTERRUPTED' && task.stoppedBy === 'replacement'
      ? scope.t('chat.subAgent.work.replacement') : reasonLabel(scope, task.reason)
    counts.set(text, (counts.get(text) ?? 0) + 1)
  }
  return [...counts].map(([reason, count]) => scope.t('chat.subAgent.work.reasonCount', { reason, count: scope.n(count) }, count)).join(' · ')
}
function parentStatus({ t }: MessageScope, snapshot: WorkSnapshot) {
  if (snapshot.paused || snapshot.stopped) return t('chat.subAgent.work.retained')
  if (snapshot.blocked) return t('chat.subAgent.work.blocked')
}

/** 已结束的组和命令仍可从摘要查看。全组暂停、失败或被阻塞时保留状态栏的处理入口。 */
export function showWorkStatus({ connection, snapshot, busy, feedback }: WorkState, hasHistory: boolean) {
  if (connection === 'offline') return !!(snapshot?.tasks.length || snapshot?.jobs.length || hasHistory || busy || feedback)
  return !!(busy || feedback || snapshot?.tasks.some(unfinished) || snapshot?.jobs.some(activeJob) ||
    ((snapshot?.paused || snapshot?.blocked) && (snapshot.tasks.length || snapshot.jobs.length)))
}

export function WorkStatusRow({ sessionId, work }: { sessionId: string; work: WorkState }) {
  const scope = useCoreMessages(), { t, n } = scope, shell = useOptionalShell()
  const [expanded, setExpanded] = useState(false)
  const { snapshot } = work, offline = work.connection === 'offline'
  const groups = groupTasks(snapshot?.tasks ?? [])
  const active = groups.filter(group => group.some(unfinished))
  const tasks = active.flat(), commands = snapshot?.jobs.filter(activeJob) ?? []
  const jobCount = t('chat.subAgent.work.jobCount', { count: n(commands.length) }, commands.length)
  const title = active.length === 1 ? t('chat.subAgent.work.group', { index: n(groups.indexOf(active[0]) + 1) }) : t('chat.subAgent.work.title')
  const parent = snapshot && parentStatus(scope, snapshot)
  const counts = [tasks.length && progress(scope, tasks), commands.length && jobCount].filter(Boolean)
  const detail = offline ? t('chat.subAgent.work.offline') : (snapshot?.paused ? [parent, ...counts] : [...counts, parent]).filter(Boolean).join(' · ')
  const content = !!(tasks.length || commands.length || parent || offline)
  return <section className="flex min-h-0 flex-col overflow-y-auto overscroll-contain">
    {content && <div className={cn(STATUS_ROW, 'gap-1')}>
      <button type="button" className={cn(STATUS_ROW_BUTTON, 'flex min-w-0 flex-1 items-center gap-2')} title={detail} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {tasks.length ? <IconRobotFace className={STATUS_ICON} /> : <IconTerminal2 className={STATUS_ICON} />}
        <span className={cn(STATUS_TITLE, 'truncate')}>{title}</span>
        <span className={cn(STATUS_DETAIL, 'flex-1 tabular-nums')}>{detail}</span>
        <IconChevronDown className={cn(STATUS_CHEVRON, expanded && 'rotate-180')} />
      </button>
      {shell && <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon-xs" aria-label={t('chat.subAgent.work.view')} onClick={() => shell.panels.openWork(sessionId)}><IconLayoutSidebarRight /></Button></TooltipTrigger><TooltipContent>{t('chat.subAgent.work.view')}</TooltipContent></Tooltip>}
      <WorkMenu scope="session" sessionId={sessionId} />
    </div>}
    <WorkFeedback sessionId={sessionId} work={work} />
    {expanded && content && <div className="px-3 pb-2">
      {(offline || parent) && <p className="py-1 text-xs text-muted-foreground">{offline ? t('chat.subAgent.work.offline') : parent}</p>}
      {snapshot && <WorkList sessionId={sessionId} snapshot={snapshot} offline={offline} compact />}
    </div>}
  </section>
}

export function SessionWorkPanel({ sessionId }: { sessionId: string }) {
  const scope = useCoreMessages(), { t } = scope, work = useSessionWork(sessionId)
  if (!work || work.connection === 'loading') return <div className="m-auto"><Spinner size="md" label={t('common.loading')} /></div>
  if (work.connection === 'readonly') return <EmptyState title={t('chat.subAgent.work.readOnly')} />
  const { snapshot } = work, offline = work.connection === 'offline'
  const parent = snapshot && parentStatus(scope, snapshot)
  return <section data-session-work={sessionId} aria-label={t('chat.subAgent.work.title')} className="flex min-h-0 min-w-0 flex-1 flex-col">
    <header className="flex h-9 shrink-0 items-center justify-between border-b border-border/60 px-3">
      <h2 className="truncate text-sm font-medium">{t('chat.subAgent.work.title')}</h2>
      <WorkMenu scope="session" sessionId={sessionId} />
    </header>
    <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-3">
      {offline ? <Notice tone="warning" title={t('chat.subAgent.work.offline')} /> : parent && <Notice title={parent} />}
      <WorkFeedback sessionId={sessionId} work={work} />
      {snapshot && !snapshot.tasks.length && !snapshot.jobs.length && <EmptyState title={t('chat.subAgent.work.empty')} />}
      {snapshot && <WorkList sessionId={sessionId} snapshot={snapshot} offline={offline} />}
    </div>
  </section>
}

/** 选中的是一次执行。宿主在另一窗口恢复任务后，新一次执行不会继承勾选。 */
function WorkList({ sessionId, snapshot, offline, compact = false }: { sessionId: string; snapshot: WorkSnapshot; offline: boolean; compact?: boolean }) {
  const scope = useCoreMessages(), { t, n } = scope, open = useOpenSubAgent()
  const [checked, setChecked] = useState<ReadonlyMap<string, string>>(new Map())
  const selected = snapshot.tasks.filter(task => checked.get(task.id) === task.runId && canActOnTask(task, 'stop'))
  const jobs = compact ? snapshot.jobs.filter(activeJob) : snapshot.jobs
  const toggle = (task: WorkTask, on: boolean) => setChecked(previous => {
    const next = new Map(previous)
    if (on) next.set(task.id, task.runId)
    else next.delete(task.id)
    return next
  })
  return <div className="min-w-0 divide-y divide-border/60">
    {!offline && !!selected.length && <div className="flex flex-wrap items-center gap-1 py-1 text-xs">
      <span className="me-auto">{t('chat.subAgent.work.selected', { count: n(selected.length) })}</span>
      <Button size="xs" variant="ghost" onClick={() => setChecked(new Map())}>{t('chat.subAgent.work.clear')}</Button>
      <WorkMenu scope="selected" sessionId={sessionId} tasks={selected} />
    </div>}
    {groupTasks(snapshot.tasks).map((group, index) => {
      if (compact && !group.some(unfinished)) return null
      const groupLabel = t('chat.subAgent.work.group', { index: n(index + 1) })
      return <section key={group[0]!.groupId} className="py-1">
        <header className="flex flex-wrap items-center justify-between gap-1">
          <h3 className="text-sm font-medium">{groupLabel}</h3>
          {!offline && <WorkMenu scope="group" sessionId={sessionId} tasks={group} />}
        </header>
        {!offline && <p className="text-xs tabular-nums text-muted-foreground">
          {progress(scope, group)} · {usage(scope, summarizeTasks(group).tokens)}
          {compact && <span className="block">{reasonCounts(scope, group)}</span>}
        </p>}
        <ul className="mt-1">
          {group.map(task => {
            const name = task.label || task.id
            return <li key={task.id} className="flex min-w-0 items-start gap-2 py-1">
              {!offline && canActOnTask(task, 'stop') && <Checkbox aria-label={t('chat.subAgent.work.select', { name })} className="mt-1" checked={checked.get(task.id) === task.runId} onCheckedChange={on => toggle(task, on)} />}
              <button type="button" className="focus-ring min-w-0 flex-1 rounded-md text-left hover:bg-accent" title={t('chat.subAgent.openSession', { name })} onClick={() => open({ sessionId: task.id, label: name, cwd: task.cwd ?? '' })}>
                <span className="flex min-h-6 items-center gap-2 text-sm"><span className="min-w-0 flex-1 truncate">{name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{t('chat.subAgent.status.' + (offline ? 'unknown' : taskStatus(task)))}</span>
                </span>
                <TaskMeta task={task} offline={offline} compact={compact} />
              </button>
              {!offline && <WorkMenu scope="task" sessionId={sessionId} tasks={[task]} />}
            </li>
          })}
        </ul>
      </section>
    })}
    {!!jobs.length && <section className="pt-2"><h3 className="text-sm font-medium">{t('chat.subAgent.work.jobs')}</h3>
      <ul>{jobs.map(job => <JobRow key={job.id} sessionId={sessionId} job={job} offline={offline} snapshot={snapshot} />)}</ul>
    </section>}
  </div>
}

function JobRow({ sessionId, job, offline, snapshot }: { sessionId: string; job: WorkJob; offline: boolean; snapshot: WorkSnapshot }) {
  const { t, n } = useCoreMessages()
  const owner = job.owner === sessionId ? t('chat.subAgent.work.main') : snapshot.tasks.find(task => task.id === job.owner)?.label || job.owner
  return <li className="space-y-1 py-2 text-xs">
    <div className="flex items-center justify-between gap-1">
      <code className="min-w-0 wrap-anywhere text-selectable">{job.label || job.kind}</code>
      {!offline && job.status === 'running' && (job.owner === sessionId || snapshot.tasks.some(task => task.id === job.owner && task.controllable)) && <StopJob job={job} sessionId={sessionId} />}
    </div>
    <p className="wrap-anywhere text-muted-foreground">{t('chat.subAgent.work.owner', { owner })} · {t(offline ? 'chat.subAgent.status.unknown' : 'chat.subAgent.work.jobStatus.' + job.status)}
      {job.exitCode != null && <> · {t('chat.subAgent.work.exit', { code: n(job.exitCode) })}</>}
    </p>
    {job.output && <details><summary className="focus-ring text-muted-foreground">{t('chat.subAgent.work.jobOutput')}</summary>
      <pre className="text-selectable max-h-48 overflow-y-auto whitespace-pre-wrap wrap-anywhere py-1">{job.output}</pre>
    </details>}
  </li>
}

function TaskDuration({ task }: { task: WorkTask }) {
  const { locale } = useCoreMessages(), [now, setNow] = useState(Date.now)
  const running = task.endedAt == null && (task.state === 'running' || task.state === 'waiting')
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  if (!running && task.endedAt == null) return null
  return <> · {formatDuration((task.endedAt ?? now) - task.startedAt, locale())}</>
}

function TaskMeta({ task, offline, compact }: { task: WorkTask; offline: boolean; compact?: boolean }) {
  const scope = useCoreMessages(), { t } = scope
  const by = task.stoppedBy && ['user', 'parent', 'replacement'].includes(task.stoppedBy) ? t('chat.subAgent.work.stoppedBy.' + task.stoppedBy) : undefined
  const detail = [by, task.reason && reasonLabel(scope, task.reason)].filter(Boolean).join(' · ')
  return <span className="block min-w-0 wrap-anywhere text-xs text-muted-foreground">
    {!offline && detail && <span className="block">{detail}</span>}
    {!compact && <><span className="block tabular-nums">{taskModel(scope, task)} · {usage(scope, task.tokens)}{!offline && <TaskDuration task={task} />}</span>
      {task.cwd && <span className="block truncate font-mono" title={task.cwd}>{task.cwd}</span>}
    </>}
    {!task.controllable && <span className="block">{t('chat.subAgent.work.historical')}</span>}
  </span>
}

/** 详情固定在子会话记录上方，滚动记录或自动跟随末尾时仍能操作。 */
export function TaskDetail({ sessionId, task, work }: { sessionId: string; task?: WorkTask; work: WorkState }) {
  const { t } = useCoreMessages(), shell = useOptionalShell()
  if (work.connection === 'offline') return <Notice tone="warning" title={t('chat.subAgent.work.offline')} />
  if (work.connection === 'readonly') return <p className="px-3 py-1 text-xs text-muted-foreground">{t('chat.subAgent.work.readOnly')}</p>
  if (!task) return null
  return <div className="max-h-48 shrink-0 space-y-1 overflow-y-auto border-b border-border/60 px-3 py-2">
    <div className="flex min-w-0 items-start gap-1">
      <div className="min-w-0 flex-1 text-selectable"><TaskMeta task={task} offline={false} /></div>
      {shell && <Button size="xs" variant="ghost" onClick={() => shell.panels.openWork(sessionId)}>{t('chat.subAgent.work.title')}</Button>}
      <WorkMenu scope="task" sessionId={sessionId} tasks={[task]} />
    </div>
    <WorkFeedback sessionId={sessionId} work={work} />
  </div>
}
