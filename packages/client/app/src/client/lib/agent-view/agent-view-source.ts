import type { Message } from '@/types'

/**
 * 画中画的画面源：一个会话里正被操控的窗口或标签，每个一张卡片。
 * 画中画只写一份，每一路被操控的对象各写一个画面源（目前只有内置浏览器）。
 */
export interface AgentViewSource {
  /**
   * 订阅一个会话的卡片；卡片有增减或字段变化时整组推一次。返回取消订阅的函数。
   * 订阅时先同步推一次当前的整组（可能是空数组），画中画据此知道切回来的会话现有哪些卡片。
   */
  watch(sessionId: string, listener: (cards: readonly AgentViewCard[]) => void): () => void
}

export interface AgentViewCard {
  /** 在这个画面源里唯一，且不会变。 */
  id: string
  /** 悬停时显示：应用名或网站域名。 */
  label: string
  /** 应用或网站图标的地址。 */
  icon?: string
  /** 画面宽高比（宽/高），未知时为 null。 */
  aspect: number | null
  /** 最近一次被操作的时刻（毫秒），叠放时最近的在最前。 */
  activeAt: number
  /** 本轮已结束，显示完成效果；退场计时归画中画核心。 */
  done: boolean
  /** 光标在画面里的位置（0～1）；pulse 每点击一次加 1；本轮结束为 null。 */
  cursor: { x: number; y: number; pulse: number } | null
  /** 取流失败：画中画显示图标与「画面不可用」，恢复取流后置回 false。 */
  unavailable: boolean
  /** 把画面挂进画中画给的容器，返回停止取流的函数。 */
  mount(container: HTMLElement): () => void
  /** 用户点画面：跳到被控的地方。 */
  focus(): void
}

/** 叠放上限，也是胶囊里的图标数（无依据，待实测）。 */
export const AGENT_VIEW_STACK_LIMIT = 3
/** 卡片变 done 起多久后退场（照 Codex 实测）。 */
export const AGENT_VIEW_DONE_LINGER_MS = 30_000

/** 偏好键，全局一份。 */
export const AGENT_VIEW_KEYS = {
  /** 「总是隐藏画中画」，布尔。 */
  alwaysHide: 'agentView.alwaysHide',
  /** 按对话记的显示或隐藏：`{ [sessionId]: 'shown' | 'hidden' }`。 */
  sessions: 'agentView.sessions',
  /** 停的角。 */
  corner: 'agentView.corner',
  /** 宽度。 */
  width: 'agentView.width',
} as const

/** 一个对话记下的画中画显示方式。 */
export type AgentViewSessionMode = 'shown' | 'hidden'

/**
 * 这一轮是不是由定时任务发起（无人值守的判据之一，与电脑操控插件一致）：
 * 这一轮的消息里有 `systemNote.kind === 'schedule'` 的系统提示行。子 agent 的会话不会成为当前对话，不在这里判断。
 */
export function isScheduledTurn(messages: readonly Message[], turnId: string): boolean {
  return messages.some(message => message.turnId === turnId && message.systemNote?.kind === 'schedule')
}
