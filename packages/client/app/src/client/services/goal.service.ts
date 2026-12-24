import type { ChatGoal } from "@/types"
import type { ChatRunSetup } from "./chat.service"

/** 创建 Goal：目标与这段运行要用的会话设置。 */
export interface GoalCreateRequest extends ChatRunSetup {
  sessionId: string
  /** 会话所属项目；会话还没在宿主上建出来（新对话）时建在这个项目里。 */
  projectId: string | null
  objective: string
}

/**
 * Goal 由宿主保存并运行：会话空闲、Goal 进行中时，宿主自己一轮一轮地发提示词，界面经对话服务的「会话开始运行」通知跟随显示。
 * 这里只读写 Goal 的状态；写操作按 id 与修订号比较并交换，修订过期时宿主拒绝。
 */
export interface GoalService {
  /** 读一次会话当前的 Goal；宿主上还没有这个会话（新对话）时为 null。 */
  get(sessionId: string): Promise<ChatGoal | null>
  /** 订阅会话的 Goal（没有时为 null），变化时回调；返回取消订阅的函数。 */
  watch(sessionId: string, handler: (goal: ChatGoal | null) => void): () => void
  /** 任一会话的宿主开始或停止为 Goal 安排轮次（自动化等待 Goal 结束时据此重新判断）。 */
  onChanged(handler: (sessionId: string) => void): () => void
  /** 创建 Goal 并返回它；宿主随后在会话空闲时开始运行第一轮。 */
  create(request: GoalCreateRequest): Promise<ChatGoal>
  edit(sessionId: string, goal: ChatGoal, objective: string): Promise<void>
  /** 暂停；宿主正在运行这个 Goal 的一轮时停止它。 */
  pause(sessionId: string, goal: ChatGoal): Promise<void>
  /** 继续暂停的或未激活的 Goal；宿主随后在会话空闲时运行下一轮。 */
  resume(sessionId: string, goal: ChatGoal): Promise<void>
  clear(sessionId: string, goal: ChatGoal): Promise<void>
}
