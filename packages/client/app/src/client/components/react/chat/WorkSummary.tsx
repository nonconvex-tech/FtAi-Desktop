import { useEffect, useState, type ReactNode } from 'react'
import { IconListCheck, IconRobotFace, IconTerminal2, IconX } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSessionWork } from '@/composables/react/useSessionWork'
import { useShell } from '@/composables/react/useShell'
import { CHAT_SUMMARY_ROWS } from '@/lib/chat-summary-items'
import { canActOnTask, canStopJob, orderJobs, selectedTasks, summaryAgents } from '@/lib/session-work'
import type { WorkState } from '@/stores/react/session-work'
import type { Session } from '@/types'
import type { WorkJob, WorkSnapshot } from '@/types/session-work'
import { Button } from '../ui/Button'
import { Checkbox } from '../ui/Checkbox'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { ChatSummaryRowButton, ChatSummarySection, ExpandRow } from './ChatSummaryParts'
import { useOpenSubAgent, useSessionSubAgents } from './SubAgent'
import { StopJobs, WorkMenu, reasonLabel, taskStatus } from './WorkActions'

/** 默认只给一行名称和状态。进入多选时才展开全部，取消选择后回到原来的折叠状态。 */
function useSelection<T>(work?: WorkState) {
  const [expanded, setExpanded] = useState(false)
  const [checked, setChecked] = useState<Map<string, T>>()
  const selecting = !!checked && work?.connection === 'live' && !work.busy
  useEffect(() => {
    if (work?.connection !== 'live' || work.busy) setChecked(undefined)
  }, [work?.connection, work?.busy])
  function toggle(id: string, value: T, on: boolean) {
    setChecked(previous => {
      const next = new Map(previous)
      if (on) next.set(id, value)
      else next.delete(id)
      return next
    })
  }
  const more = <ExpandRow expanded={expanded} onToggle={() => setExpanded(!expanded)} />
  return { selecting, checked, toggle, limit: selecting || expanded ? undefined : CHAT_SUMMARY_ROWS,
    more: selecting ? null : more, switchMode: () => setChecked(selecting ? undefined : new Map()) }
}

function SelectionButton({ label, selecting, onClick }: { label: string; selecting: boolean; onClick(): void }) {
  const { t } = useCoreMessages()
  const text = selecting ? t('chat.subAgent.work.clear') : label
  return <Tooltip><TooltipTrigger asChild>
    <Button size="icon-xs" variant="ghost" className="icon-button-tertiary" aria-label={text} aria-pressed={selecting} onClick={onClick}>
      {selecting ? <IconX /> : <IconListCheck />}
    </Button>
  </TooltipTrigger><TooltipContent>{text}</TooltipContent></Tooltip>
}

function WorkRow({ kind, name, status, title, onOpen, action, selection }: {
  kind: 'job' | 'agent'; name: string; status: string; title: string; onOpen(): void; action?: ReactNode
  selection?: { checked: boolean; toggle(on: boolean): void }
}) {
  const { t } = useCoreMessages()
  return <div className="chat-summary-work-row flex min-w-0 items-center rounded-lg hover:bg-accent" data-work-row={kind}>
    {selection ? <label className="chat-summary-row min-w-0 flex-1" title={title}>
      <Checkbox className="shrink-0" aria-label={t('chat.subAgent.work.select', { name })}
        checked={selection.checked} onCheckedChange={on => selection.toggle(on === true)} />
      <span className="chat-summary-row-label">{name}</span>
      <span className="shrink-0 text-xs text-muted-foreground">{status}</span>
    </label> : <ChatSummaryRowButton className="min-w-0 flex-1 hover:bg-transparent" icon={kind === 'job' ? IconTerminal2 : IconRobotFace} label={name} meta={status} title={title} onClick={onOpen} />}
    {action}
  </div>
}

export function WorkSummary({ session }: { session: Session }) {
  const work = useSessionWork(session.id)
  return <>
    <AgentsSection session={session} work={work} />
    {!!work?.snapshot?.jobs.length && <JobsSection sessionId={session.id} work={work} snapshot={work.snapshot} />}
  </>
}

function AgentsSection({ session, work }: { session: Session; work?: WorkState }) {
  const messages = useCoreMessages(), { t, n } = messages, open = useOpenSubAgent(), { chatSummary } = useShell()
  const { agents: history, status: legacy } = useSessionSubAgents(session.id, !work || work.connection === 'readonly')
  const selection = useSelection<string>(work)
  const tasks = work?.snapshot?.tasks ?? [], live = work?.connection === 'live'
  // 编辑重发后可能只有接替过来的任务，没有对应委派消息。反过来，只有历史消息的条目绝不提供控制权。
  const byId = new Map(tasks.map(task => [task.id, task]))
  function status(id: string) {
    if (!work || work.connection === 'readonly') return legacy(id)
    const task = byId.get(id)
    return live && task ? taskStatus(task) : 'unknown'
  }
  const ordered = summaryAgents(history, tasks, id => ['running', 'queued', 'waiting', 'pausing', 'stopping'].includes(status(id)))
  if (!ordered.length) return null
  const selected = selection.selecting && selection.checked ? selectedTasks(tasks, selection.checked) : []
  const editableCount = tasks.filter(task => canActOnTask(task, 'stop')).length
  const controls = live && <>
    {!selection.selecting && <WorkMenu scope="agents" sessionId={session.id} />}
    {!!selected.length && <WorkMenu scope="selected" sessionId={session.id} tasks={selected} />}
    {(selection.selecting || editableCount > 1) &&
      <SelectionButton label={t('chat.subAgent.work.selectAgents')} selecting={selection.selecting} onClick={selection.switchMode} />}
  </>
  return <ChatSummarySection title={t('chat.summary.subAgents')} count={selection.selecting ? t('chat.subAgent.work.selected', { count: n(selected.length) }) : n(ordered.length)} action={controls}>
    {ordered.slice(0, selection.limit).map(agent => {
      const id = agent.sessionId, task = byId.get(id), current = status(id)
      const name = agent.label || task?.label || t('sidePanel.tabs.subAgent')
      const reason = live && task?.reason ? reasonLabel(messages, task.reason) : undefined
      const meta = current === 'blocked' && task?.reason === 'QUOTA' && reason ? reason : t('chat.subAgent.status.' + current)
      const title = [t('chat.subAgent.openSession', { name }), reason].filter(Boolean).join(' · ')
      const editable = live && task && canActOnTask(task, 'stop')
      const onOpen = () => { chatSummary.closePeek(); open({ sessionId: id, label: name, cwd: task?.cwd ?? session.cwd ?? '' }) }
      return <WorkRow key={id} kind="agent" name={name} status={meta} title={title} onOpen={onOpen}
        selection={selection.selecting && editable ? { checked: selection.checked?.get(id) === task.runId, toggle: on => selection.toggle(id, task.runId, on) } : undefined}
        action={!selection.selecting && live && task && <WorkMenu scope="row" sessionId={session.id} row={{ task, name, open: onOpen }} />} />
    })}
    {ordered.length > CHAT_SUMMARY_ROWS && selection.more}
  </ChatSummarySection>
}

function jobKey(job: WorkJob) { return JSON.stringify([job.owner, job.id, job.startedAt]) }

function JobsSection({ sessionId, work, snapshot }: { sessionId: string; work: WorkState; snapshot: WorkSnapshot }) {
  const { t, n } = useCoreMessages(), shell = useShell(), selection = useSelection<number>(work)
  const live = work.connection === 'live', jobs = orderJobs(snapshot.jobs)
  const editable = jobs.filter(job => canStopJob(sessionId, snapshot, job))
  const selected = selection.selecting ? editable.filter(job => selection.checked?.get(jobKey(job)) === job.startedAt) : []
  const controls = live && <>
    {!!selected.length && <StopJobs placement="selection" jobs={selected} sessionId={sessionId} />}
    {(selection.selecting || editable.length > 1) && <SelectionButton label={t('chat.subAgent.work.selectJobs')} selecting={selection.selecting} onClick={selection.switchMode} />}
  </>
  return <ChatSummarySection title={t(selection.selecting ? 'chat.subAgent.work.selectedJobs' : 'chat.subAgent.work.jobs')} count={selection.selecting ? t('chat.subAgent.work.selected', { count: n(selected.length) }) : n(jobs.length)} action={controls}>
    {jobs.slice(0, selection.limit).map(job => {
      const name = job.label || job.kind, key = jobKey(job)
      const owner = job.owner === sessionId ? t('chat.subAgent.work.main') : snapshot.tasks.find(task => task.id === job.owner)?.label || job.owner
      const title = `${name} · ${t('chat.subAgent.work.owner', { owner })}`
      const status = t(live ? 'chat.subAgent.work.jobStatus.' + job.status : 'chat.subAgent.status.unknown')
      const stoppable = live && canStopJob(sessionId, snapshot, job)
      const onOpen = () => { shell.chatSummary.closePeek(); shell.panels.openJob(sessionId, job) }
      return <WorkRow key={key} kind="job" name={name} title={title} status={status} onOpen={onOpen}
        selection={selection.selecting && stoppable ? { checked: selection.checked?.get(key) === job.startedAt, toggle: on => selection.toggle(key, job.startedAt, on) } : undefined}
        action={!selection.selecting && live && <WorkMenu scope="row" sessionId={sessionId} row={{ job, name, open: onOpen }} />} />
    })}
    {jobs.length > CHAT_SUMMARY_ROWS && selection.more}
  </ChatSummarySection>
}
