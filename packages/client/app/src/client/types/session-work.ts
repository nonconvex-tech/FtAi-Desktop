/** 任务 ID 跨执行保持不变，runId 用来约束一次操作所针对的那次执行。 */
export interface WorkTarget { id: string; runId: string }
export interface WorkModel { provider: string; model: string; reasoningEffort?: string }
export type WorkTaskAction = 'pause' | 'stop' | 'resume' | 'retry'
export interface WorkTask extends WorkTarget {
  groupId: string
  label: string
  state: 'queued' | 'running' | 'waiting' | 'paused' | 'blocked' | 'failed' | 'completed' | 'cancelled'
  reason?: string
  stoppedBy?: string
  provider?: string
  model?: string
  startedAt: number
  endedAt?: number
  tokens?: number
  cwd?: string
  controllable: boolean
  pending?: 'pause' | 'stop'
}
export interface WorkJob {
  id: string
  owner: string
  /** 旧版快照缺少启动时间，只能展示，不能按可复用的命令编号执行停止。 */
  startedAt?: number
  kind: string
  label: string
  status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  exitCode?: number
  output?: string
}
export interface WorkSnapshot {
  tasks: WorkTask[]
  jobs: WorkJob[]
  paused: boolean
  stopped?: boolean
  blocked: boolean
}

/** 选择任务时必须明确目标，空列表绝不扩成整个会话；只有恢复和重试可以更换模型。 */
export type WorkCommand =
  | { action: 'pause' | 'stop'; targets: WorkTarget[] }
  | { action: 'resume' | 'retry'; targets: WorkTarget[]; model?: WorkModel }
  | { action: 'pauseAll' | 'stopAll' }
  | { action: 'stopJob'; jobId: string; jobStartedAt: number; jobOwner: string }
export interface WorkResult { id: string; outcome: 'accepted' | 'skipped' | 'rejected'; reason?: string }
