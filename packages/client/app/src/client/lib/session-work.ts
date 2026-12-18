import type { WorkCommand, WorkJob, WorkSnapshot, WorkTask, WorkTaskAction } from '@/types/session-work'
import type { SessionSubAgent } from './chat-summary-items'

/** 历史委派和接替任务按子会话去重。活动、待处理、已结束或仅有历史依次排列，同类中新委派的在前。 */
export function summaryAgents(history: readonly SessionSubAgent[], tasks: readonly WorkTask[], running: (id: string) => boolean) {
  const indexed = new Map(history.map(agent => [agent.sessionId, agent]))
  const attention = new Set<string>()
  for (const task of tasks) {
    indexed.set(task.id, { sessionId: task.id, label: indexed.get(task.id)?.label || task.label })
    if (unfinished(task)) attention.add(task.id)
  }
  return [...indexed.values()].reverse().map(agent => ({ agent, rank: running(agent.sessionId) ? 0 : attention.has(agent.sessionId) ? 1 : 2 }))
    .sort((a, b) => a.rank - b.rank).map(item => item.agent)
}

const ACTIONS: Record<WorkTask['state'], readonly WorkTaskAction[]> = {
  queued: ['pause', 'stop'], running: ['pause', 'stop'], waiting: ['pause', 'stop'],
  paused: ['resume', 'stop'], blocked: ['resume', 'retry', 'stop'], failed: ['resume', 'retry', 'stop'],
  completed: [], cancelled: [],
}

export function canActOnTask(task: WorkTask, action: WorkTaskAction): boolean {
  if ((action === 'resume' || action === 'retry') && task.reason === 'TOOL_OUTCOME_UNKNOWN') return false
  return task.controllable && (!task.pending || (task.pending === 'pause' && action === 'stop')) && ACTIONS[task.state].includes(action)
}

export type JobTarget = Pick<WorkJob, 'owner' | 'id' | 'startedAt'>
export type StopCommand = Extract<WorkCommand, { action: 'stopJob' }>
/** 只在客户端组合多条命令，宿主仍逐条复核归属和启动时间。 */
export type WorkRequest = WorkCommand | { action: 'stopJobs'; commands: StopCommand[] }

export function sameJob(job: WorkJob, target: JobTarget) {
  return job.id === target.id && job.owner === target.owner && job.startedAt === target.startedAt
}
export function canStopJob(parent: string, snapshot: WorkSnapshot, job: WorkJob): job is WorkJob & { startedAt: number } {
  return job.status === 'running' && job.startedAt != null &&
    (job.owner === parent || snapshot.tasks.some(task => task.id === job.owner && task.controllable))
}

/** 按当前执行复核确认框里的选择，不将已换代的目标替换为同一任务的新执行。 */
export function validWorkCommand(snapshot: WorkSnapshot, command: WorkRequest, parent: string): boolean {
  if (command.action === 'stopJobs') return command.commands.length > 0 && command.commands.every(item => validWorkCommand(snapshot, item, parent))
  // Job 编号在宿主重启后会复用。旧确认框不能停止恰好拿到同一编号的新命令。
  if ('jobId' in command) return snapshot.jobs.some(job => canStopJob(parent, snapshot, job) && job.id === command.jobId
    && job.startedAt === command.jobStartedAt && job.owner === command.jobOwner)
  if (!('targets' in command)) return true
  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]))
  return command.targets.length > 0 && command.targets.every(({ id, runId }) => {
    const task = tasks.get(id)
    return task?.runId === runId && canActOnTask(task, command.action)
  })
}

export function groupTasks(tasks: readonly WorkTask[]) {
  const groups = new Map<string, WorkTask[]>()
  for (const task of tasks) {
    const group = groups.get(task.groupId)
    if (group) group.push(task)
    else groups.set(task.groupId, [task])
  }
  return [...groups.values()]
}

export function activeJob(job: WorkJob) { return job.status === 'running' || job.status === 'stopping' }
export function unfinished(task: WorkTask) { return task.state !== 'completed' && task.state !== 'cancelled' }

/** 宿主按归属返回命令。摘要跨主、子会话显示，优先展示仍在执行的命令，同类按启动时间倒序。 */
export function orderJobs(jobs: readonly WorkJob[]) {
  return [...jobs].sort((a, b) => Number(activeJob(b)) - Number(activeJob(a)) || (b.startedAt ?? 0) - (a.startedAt ?? 0))
}

/** 只在选择的那次执行仍有操作权限时保留勾选。 */
export function selectedTasks(tasks: readonly WorkTask[], checked: ReadonlyMap<string, string>) {
  return tasks.filter(task => checked.get(task.id) === task.runId && canActOnTask(task, 'stop'))
}

/** 用量缺一项就无法声称是整组用量；主会话的账单不参与此处统计。 */
export function summarizeTasks(tasks: readonly WorkTask[]) {
  let completed = 0, running = 0, attention = 0, tokens: number | undefined = 0
  for (const task of tasks) {
    if (task.state === 'completed') completed++
    if (task.state === 'running') running++
    if (task.state === 'paused' || task.state === 'blocked' || task.state === 'failed') attention++
    tokens = tokens == null || task.tokens == null ? undefined : tokens + task.tokens
  }
  return { completed, running, attention, tokens }
}
