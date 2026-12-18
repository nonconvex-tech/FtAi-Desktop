import { useState } from 'react'
import { useStore } from 'zustand'
import { IconDots, IconChevronDown, IconPlayerStop, IconX } from '@tabler/icons-react'
import type { MessageScope } from '@/i18n/react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useMainSessionId } from '@/composables/react/useMainSessionId'
import { resolveModelSelection, supportedEffort } from '@/lib/model-selection'
import { canActOnTask, canStopJob, groupTasks, summarizeTasks, validWorkCommand, type StopCommand, type WorkRequest } from '@/lib/session-work'
import { modelsOn } from '@/stores/react/workspace'
import type { WorkState } from '@/stores/react/session-work'
import type { WorkJob, WorkModel, WorkTask, WorkTaskAction } from '@/types/session-work'
import { Button } from '../ui/Button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/Dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '../ui/DropdownMenu'
import { Notice } from '../ui/Notice'
import { RadioGroup, RadioGroupItem } from '../ui/RadioGroup'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

const REASON_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'AUTH', 'INTERRUPTED', 'STALE_RUN', 'UNAUTHORIZED', 'MODEL_UNAVAILABLE', 'NOT_RESUMABLE', 'CHECK_REQUIRED', 'ALREADY_FINISHED', 'BUSY', 'UNAVAILABLE', 'INVALID_STATE', 'LIMIT_REACHED', 'TOOL_OUTCOME_UNKNOWN', 'MAX_TOKENS', 'REFUSED', 'MISSING_CREDENTIAL', 'CWD_UNAVAILABLE', 'PATH_NOT_FOUND', 'PERMISSION_DENIED', 'ABORTED', 'UNKNOWN'])
export function reasonLabel({ t }: MessageScope, code: string) {
  return REASON_CODES.has(code) ? t('chat.subAgent.work.reason.' + code) : t('chat.subAgent.work.otherReason', { code })
}
export function taskStatus(task: WorkTask) {
  return task.pending === 'pause' ? 'pausing' : task.pending === 'stop' ? 'stopping' : task.state
}
export function taskModel({ t }: MessageScope, task: Pick<WorkTask, 'provider' | 'model'>) {
  if (task.provider && task.model) return t('chat.subAgent.work.model', { provider: task.provider, model: task.model })
  return task.model || task.provider || t('chat.subAgent.work.unknownModel')
}

type Action = { command: WorkRequest; title: string; tasks?: WorkTask[]; jobs?: WorkJob[] }
type Scope = 'task' | 'group' | 'selected'

function taskActions(tasks: WorkTask[], scope: Scope): Action[] {
  const actions: Action[] = []
  const prefix = { task: 'action', group: 'groupAction', selected: 'selectedAction' }[scope]
  function add(action: WorkTaskAction, subset: WorkTask[], key: string = action) {
    if (!subset.length) return
    actions.push({ title: prefix + '.' + key, command: { action, targets: subset.map(({ id, runId }) => ({ id, runId })) }, tasks: subset })
  }
  const eligible = (action: WorkTaskAction) => tasks.filter(task => canActOnTask(task, action))
  const paused = eligible('resume').filter(task => task.state === 'paused'), retry = eligible('retry')
  add('pause', eligible('pause'))
  add('resume', scope === 'selected' && paused.length ? eligible('resume') : paused)
  add('retry', retry)
  if (scope === 'group' && paused.length && retry.length) add('resume', eligible('resume'), 'continue')
  add('stop', eligible('stop'))
  return actions
}

function destructive({ action }: WorkRequest) {
  return action === 'stop' || action === 'stopAll' || action === 'stopJob' || action === 'stopJobs'
}

export function usage({ t, n }: MessageScope, tokens?: number) {
  return tokens == null ? t('chat.subAgent.work.unknownTokens') : t('chat.subAgent.work.tokens', { count: n(tokens) }, tokens)
}

type StoppableJob = WorkJob & { startedAt: number }
function stopJobsAction(jobs: StoppableJob[]): Action {
  const commands: StopCommand[] = jobs.map(job => ({ action: 'stopJob', jobId: job.id, jobOwner: job.owner, jobStartedAt: job.startedAt }))
  return commands.length === 1
    ? { title: 'action.stopJob', command: commands[0]!, jobs }
    : { title: 'action.stopJobs', command: { action: 'stopJobs', commands }, jobs }
}

type SummaryItem = { name: string; open(): void } & ({ task: WorkTask } | { job: WorkJob })
type MenuScope =
  | { scope: 'row'; row: SummaryItem; tasks?: never }
  | { scope: 'task' | 'selected'; tasks: WorkTask[]; row?: never }
  | { scope: 'session' | 'agents'; tasks?: never; row?: never }

/** 组操作基于整组快照，不能把摘要折叠后的前三项当成全组。列表行只操作对应任务。 */
export function WorkMenu({ sessionId, scope, tasks, split = false, row }: { sessionId: string; split?: boolean } & MenuScope) {
  const messages = useCoreMessages(), { t, n } = messages, app = useApplication()
  const work = useStore(app.subAgents.work.store, state => state.get(sessionId))
  const [choice, setChoice] = useState<Action>()
  if (work?.connection !== 'live' || !work.snapshot) return null
  const groups = scope === 'agents' || (scope === 'session' && !split) ? groupTasks(work.snapshot.tasks).map((group, index) => {
    const { completed, tokens } = summarizeTasks(group)
    const name = t('chat.subAgent.work.group', { index: n(index + 1) })
    const progress = t('chat.subAgent.batch.progress', { done: n(completed), total: n(group.length) })
    return { id: group[0]!.groupId, name, summary: `${progress} · ${usage(messages, tokens)}`, actions: taskActions(group, 'group') }
  }).filter(group => group.actions.length) : []
  let actions: Action[] = []
  if (scope === 'session') {
    actions = [
      { title: 'action.pauseAll', command: { action: 'pauseAll' } },
      { title: 'action.stopAll', command: { action: 'stopAll' } },
    ]
  } else if (scope === 'row') {
    if ('task' in row) actions = taskActions([row.task], 'task')
    else if (canStopJob(sessionId, work.snapshot, row.job)) actions = [stopJobsAction([row.job])]
  } else if (tasks) actions = taskActions(tasks, scope)
  const label = t('chat.subAgent.work.' + ({ session: 'controls', task: 'taskActions', agents: 'groupActions', selected: 'selectionActions', row: 'rowActions' }[scope]), { name: row?.name ?? tasks?.[0]?.label })
  const items = (list: Action[]) => list.map(action => <DropdownMenuItem key={action.title} variant={destructive(action.command) ? 'destructive' : 'default'} onSelect={() => setChoice(action)}>
    {t('chat.subAgent.work.' + action.title)}
  </DropdownMenuItem>)
  return <>
    {(!!row || !!actions.length || !!groups.length) && <DropdownMenu>
      <Tooltip><TooltipTrigger asChild><DropdownMenuTrigger asChild>
        <Button size={split ? 'icon-sm' : 'icon-xs'} variant={split ? 'secondary' : 'ghost'} aria-label={label} disabled={!!work.busy}
          className={row ? 'chat-summary-work-menu icon-button-tertiary' : undefined}>
          {split ? <IconChevronDown /> : <IconDots />}
        </Button>
      </DropdownMenuTrigger></TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip>
      <DropdownMenuContent align="end" side={scope === 'session' ? 'top' : 'bottom'}>
        {groups.map(group => groups.length === 1 ? <div key={group.id}>
          <DropdownMenuLabel>{group.name} · {group.summary}</DropdownMenuLabel>
          {items(group.actions)}
        </div> : <DropdownMenuSub key={group.id}>
          <DropdownMenuSubTrigger>{group.name} · {group.summary}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>{items(group.actions)}</DropdownMenuSubContent>
        </DropdownMenuSub>)}
        {row && <DropdownMenuItem onSelect={row.open}>{t('chat.subAgent.work.details')}</DropdownMenuItem>}
        {(!!groups.length || !!row) && !!actions.length && <DropdownMenuSeparator />}
        {items(actions)}
      </DropdownMenuContent>
    </DropdownMenu>}
    {choice && <ConfirmWork sessionId={sessionId} choice={choice} close={() => setChoice(undefined)} />}
  </>
}

export function StopJobs({ sessionId, jobs, placement = 'detail' }: { sessionId: string; jobs: StoppableJob[]; placement?: 'selection' | 'detail' }) {
  const { t } = useCoreMessages(), app = useApplication()
  const [choice, setChoice] = useState<Action>()
  const busy = useStore(app.subAgents.work.store, state => !!state.get(sessionId)?.busy)
  if (!jobs.length) return null
  const action = stopJobsAction(jobs)
  const choose = () => setChoice(action)
  const label = t('chat.subAgent.work.' + action.title)
  return <>
    {placement === 'selection' && <Tooltip><TooltipTrigger asChild>
      <Button size="icon-xs" variant="ghost" className="icon-button-tertiary" aria-label={label} disabled={busy} onClick={choose}><IconPlayerStop /></Button>
    </TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip>}
    {placement === 'detail' && <Button size="xs" variant="ghost" disabled={busy} onClick={choose}>{label}</Button>}
    {choice && <ConfirmWork sessionId={sessionId} choice={choice} close={() => setChoice(undefined)} />}
  </>
}

function ConfirmWork({ sessionId, choice: { title, command, tasks, jobs }, close }: { sessionId: string; choice: Action; close(): void }) {
  const app = useApplication(), scope = useCoreMessages(), { t } = scope, main = useMainSessionId()
  const work = useStore(app.subAgents.work.store, state => state.get(sessionId))
  const resuming = command.action === 'resume' || command.action === 'retry'
  // 选中后冻结用户看过的目标模型。目录或主会话被另一窗口改动时，不替用户改发给新服务商。
  const [target, setTarget] = useState<WorkModel>()
  const session = useStore(app.workspace.store, state => state.sessions.get(sessionId))
  const models = useStore(app.workspace.store, state => modelsOn(state, session?.device, sessionId).models)
  const selection = useStore(app.workspace.store, state => modelsOn(state, session?.device, sessionId).selection)
  const effort = useStore(app.workspace.store, state => session?.reasoningEffort ?? state.defaultEffort)
  const chosen = resolveModelSelection(models.providers, { providerName: session?.selectedProviderName, model: session?.selectedModel }, selection)
  // 编排模式是主会话的合成项，不能直接交给子任务。第三方模型可能没有推理档位。
  const model = models.providers.find(p => p.name === chosen.providerName)?.models.find(m => m.id === chosen.model && !m.orchestrator)
  const current = model && { provider: chosen.providerName, model: model.id, reasoningEffort: supportedEffort(model, effort) }
  const displayed = target ?? current
  const changed = target && (target.provider !== current?.provider || target.model !== current?.model || target.reasoningEffort !== current?.reasoningEffort)
  const valid = work?.connection === 'live' && work.snapshot && validWorkCommand(work.snapshot, command, sessionId)
  if (main !== sessionId || !session || session.archived || session.device || session.ephemeralKind) return null
  const submit = () => {
    if (!valid || changed || work.busy) return
    void app.subAgents.work.manage(sessionId, resuming && target ? { ...command, model: target } : command)
    close()
  }
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{t('chat.subAgent.work.' + title)}</DialogTitle>
        <DialogDescription>{t('chat.subAgent.work.scope.' + command.action)}</DialogDescription>
      </DialogHeader>
      {jobs && <ul className="max-h-48 divide-y divide-border/60 overflow-y-auto text-sm">
        {jobs.map(job => {
          const owner = job.owner === sessionId ? t('chat.subAgent.work.main') : work?.snapshot?.tasks.find(task => task.id === job.owner)?.label || job.owner
          return <li className="wrap-anywhere py-1.5" key={job.id}><code>{job.label || job.kind}</code>
            <p className="text-xs text-muted-foreground">{t('chat.subAgent.work.owner', { owner })} · {job.id}</p>
          </li>
        })}
      </ul>}
      {tasks && <ul className="max-h-48 divide-y divide-border/60 overflow-y-auto text-sm">
        {tasks.map(task => <li key={task.id} className="wrap-anywhere py-1.5">{task.label || task.id}
          {resuming && <p className="text-xs text-muted-foreground">{taskModel(scope, task)}</p>}
        </li>)}
      </ul>}
      {resuming && <RadioGroup aria-label={t('chat.subAgent.work.chooseModel')} value={target ? 'main' : 'original'} onValueChange={value => setTarget(value === 'main' ? current : undefined)}>
        <RadioGroupItem value="original">{t('chat.subAgent.work.original')}</RadioGroupItem>
        <RadioGroupItem value="main" disabled={!current}>
          {t('chat.subAgent.work.follow')}
          <span className="block wrap-anywhere text-xs text-muted-foreground">{displayed ? taskModel(scope, displayed) : t('chat.subAgent.work.reason.MODEL_UNAVAILABLE')}</span>
        </RadioGroupItem>
      </RadioGroup>}
      {resuming && !target && <p className="text-xs text-muted-foreground">{t('chat.subAgent.work.originalDisclosure')}</p>}
      {target && <Notice tone="warning" title={t(changed ? 'chat.subAgent.work.modelChanged' : 'chat.subAgent.work.disclosure', { provider: target.provider })} />}
      {!valid && <Notice tone="warning" title={t('chat.subAgent.work.changed')} />}
      <DialogFooter>
        <Button variant="outline" onClick={close}>{t('common.cancel')}</Button>
        <Button variant={destructive(command) ? 'destructive' : 'default'} disabled={!valid || !!work.busy || !!changed} onClick={submit}>
          {t(target ? 'chat.subAgent.work.confirmModel' : 'chat.subAgent.work.action.' + command.action)}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

/** 回执与任务状态独立展示，尤其是已受理终止但进程仍未退出的情况。 */
export function WorkFeedback({ sessionId, work }: { sessionId: string; work: WorkState }) {
  const app = useApplication(), scope = useCoreMessages(), { t, n } = scope
  const { feedback } = work
  if (work.busy) return <p role="status" className="px-3 text-xs text-muted-foreground">{t('chat.subAgent.work.submitting')}</p>
  if (!feedback) return null
  const close = <Button variant="ghost" size="icon-xs" aria-label={t('common.close')} onClick={() => app.subAgents.work.dismiss(sessionId)}><IconX /></Button>
  if (!Array.isArray(feedback)) return <Notice tone="warning" action={close} title={t('chat.subAgent.work.' + feedback)} />
  const totals = { accepted: 0, rejected: 0, skipped: 0, unconfirmed: 0 }
  for (const result of feedback) totals[result.outcome]++
  const summary = t('chat.subAgent.work.results', { accepted: n(totals.accepted), skipped: n(totals.skipped), rejected: n(totals.rejected) })
  const title = totals.unconfirmed ? `${summary} · ${t('chat.subAgent.work.unconfirmed', { count: n(totals.unconfirmed) })}` : summary
  return <Notice tone={totals.rejected || totals.unconfirmed ? 'warning' : 'info'} action={close} title={title}>
    <details>
      <summary className="focus-ring">{t('chat.subAgent.work.resultDetails')}</summary>
      <p>{t('chat.subAgent.work.acceptedHint')}</p>
      <ul>{feedback.map(({ id, outcome, reason, label }) => <li key={id}>
        {id === sessionId ? t('chat.subAgent.work.main') : label || id} · {t('chat.subAgent.work.outcome.' + outcome)}{reason && <> · {reasonLabel(scope, reason)}</>}
      </li>)}</ul>
    </details>
  </Notice>
}
