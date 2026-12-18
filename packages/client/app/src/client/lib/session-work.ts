import type { WorkCommand, WorkJob, WorkSnapshot, WorkTask, WorkTaskAction } from '@/types/session-work'

const ACTIONS: Record<WorkTask['state'], readonly WorkTaskAction[]> = {
  queued: ['pause', 'stop'], running: ['pause', 'stop'], waiting: ['pause', 'stop'],
  paused: ['resume', 'stop'], blocked: ['resume', 'retry', 'stop'], failed: ['resume', 'retry', 'stop'],
  completed: [], cancelled: [],
}

export function canActOnTask(task: WorkTask, action: WorkTaskAction): boolean {
  if ((action === 'resume' || action === 'retry') && task.reason === 'TOOL_OUTCOME_UNKNOWN') return false
  return task.controllable && (!task.pending || (task.pending === 'pause' && action === 'stop')) && ACTIONS[task.state].includes(action)
}

/** 按当前执行复核确认框里的选择，不将已换代的目标替换为同一任务的新执行。 */
export function validWorkCommand(snapshot: WorkSnapshot, command: WorkCommand): boolean {
  // Job 编号在宿主重启后会复用。旧确认框不能停止恰好拿到同一编号的新命令。
  if ('jobId' in command) return snapshot.jobs.some(job => job.id === command.jobId && job.status === 'running'
    && job.startedAt != null && job.startedAt === command.jobStartedAt && job.owner === command.jobOwner)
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
