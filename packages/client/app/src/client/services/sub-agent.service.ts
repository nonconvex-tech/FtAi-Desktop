import type { Message } from "@/types"
import type { WorkCommand, WorkResult, WorkSnapshot } from "@/types/session-work"

/** 子 agent 的状态：运行中、已完成（最后一轮正常完成）、已结束（最后一轮被停止或出错）。 */
export type SubAgentStatus = "running" | "completed" | "ended"

/** 子 agent 是宿主上的一个会话（侧栏不显示）；对话里的子 agent 胶囊与右栏的子会话面板读这里。 */
export interface SubAgentService {
  /** 只有本机宿主支持。断线后重订阅，旧宿主缺少方法时继续沿用只读的子会话记录。 */
  watchWork(sessionId: string, handler: (update: WorkSnapshot | 'offline' | 'readonly') => void): () => void
  /** 每次用户确认只发一条命令。应答说明是否受理，最终状态由订阅核实。 */
  manageWork(sessionId: string, command: WorkCommand): Promise<WorkResult[]>
  /**
   * 订阅子 agent 的状态，订阅时立即回调一次；返回取消订阅的函数。子 agent 会话不在会话目录里，`parentSessionId` 给出父会话，
   * 父会话在远程设备上时子会话也在那台设备上。
   */
  watchStatus(sessionId: string, handler: (status: SubAgentStatus) => void, parentSessionId?: string): () => void
  /**
   * 跟随子 agent 会话的内容：先还原一次全部消息，之后内容变化时再回调（按步骤更新，不逐字流式）。
   * 从父会话分叉出的子 agent 只还原它自己的部分。
   * @param sessionId - 子 agent 的会话 id。
   * @param cwd - 命令卡片显示用的工作目录。
   * @param handlers - `messages` 收到还原的消息；`failed` 在打开或读取失败时调用（读取失败后，之后的变化仍会再读）。
   * @returns 停止跟随的函数。
   */
  watchSession(
    sessionId: string,
    cwd: string,
    handlers: { messages: (messages: Message[]) => void; failed: () => void },
    parentSessionId?: string,
  ): () => void
}
