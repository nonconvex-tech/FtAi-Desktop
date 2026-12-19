import type { Message } from "@/types"

/** 子 agent 的状态：运行中、已完成（最后一轮正常完成）、失败（报错结束）、已停止（被用户/父会话/宿主中断）。 */
export type SubAgentStatus = "running" | "completed" | "failed" | "stopped"

/** 主会话自动唤醒闸门暂停原因：用户主动停止主会话，或主会话额度耗尽（HTTP 402）。 */
export type AutoWakePaused = "user" | "quota" | null

/** 运行中的后台命令轻量摘要（仅展示正在运行中的命令，结束后立即移出）。 */
export interface BackgroundJobSummary {
  id: string
  kind: string
  label: string
  startedAt: number
}

/** 会话轻量后台状态快照（不触盘加载冷会话）。 */
export interface BackgroundState {
  autoWakePaused: AutoWakePaused
  runningJobs: readonly BackgroundJobSummary[]
}

/** 恢复单个子 Agent 的结果。 */
export interface SubAgentResumeOutcome {
  sessionId: string
  status: "resumed" | "skipped" | "failed"
  error?: string
}

/** 子 agent 是宿主上的一个会话（侧栏不显示）；对话里的子 agent 胶囊、摘要卡片与右栏的子会话面板读这里。 */
export interface SubAgentService {
  /**
   * 订阅子 agent 的状态，订阅时立即回调一次；返回取消订阅的函数。子 agent 会话不在会话目录里，`parentSessionId` 给出父会话，
   * 父会话在远程设备上时子会话也在那台设备上。
   */
  watchStatus(sessionId: string, handler: (status: SubAgentStatus) => void, parentSessionId?: string): () => void
  /**
   * 跟随子 agent 会话的内容：先还原一次全部消息，之后内容变化时再回调（按步骤更新，不逐字流式）。
   * 从父会话分叉出的子 agent 只还原它自己的部分。
   */
  watchSession(
    sessionId: string,
    cwd: string,
    handlers: { messages: (messages: Message[]) => void; failed: () => void },
    parentSessionId?: string,
  ): () => void
  /** 订阅会话轻量后台状态（自动唤醒暂停态 + 运行中后台命令）。 */
  watchBackground?(sessionId: string, handler: (state: BackgroundState) => void): () => void
  /** 用户主动停止单个直属子 Agent（不动主会话）。 */
  stop?(parentSessionId: string, childSessionId: string): Promise<boolean>
  /** 用户主动停止当前会话名下全部正在运行的子 Agent（不动主会话）。 */
  stopAll?(parentSessionId: string): Promise<string[]>
  /** 用户恢复一个或多个失败/已停止的直属子 Agent（原上下文继续，自动跟随父会话当前模型）。 */
  resume?(parentSessionId: string, childSessionIds: readonly string[], prompt?: string): Promise<SubAgentResumeOutcome[]>
  /** 编辑重发接替会话时，将分叉点前继承的子 Agent 归属平稳交接给新主会话。 */
  transferInherited?(oldSessionId: string, newSessionId: string): Promise<number>
  /** 用户主动停止归属该会话的单条运行中后台命令。 */
  killJob?(sessionId: string, jobId: string): Promise<void>
  /** 用户主动停止归属该会话的全部运行中后台命令。 */
  killAllJobs?(sessionId: string): Promise<number>
}
