import type { Message } from '@/types'

/** 画中画的画面源与卡片是插件契约（`FeatureDefinition.viewSource`），内置浏览器那一路同样按它实现。 */
export type { AgentViewCard, AgentViewSource } from '@ftai/plugin-sdk/features'

/**
 * 叠放上限：超出时只显示最近操作的这么多张（参考 Codex 实测，原来 3）。Codex 的画中画窗口长到第 5 张就不再变大，
 * 用户目测最多显示 5 张。
 */
export const AGENT_VIEW_STACK_LIMIT = 5
/** 收起成胶囊时最多显示几个图标（3，与叠放上限分开：叠放改 5 时这个不变）。 */
export const AGENT_VIEW_CAPSULE_ICONS = 3
/** 卡片变 done 起多久后退场（照 Codex 实测）。 */
export const AGENT_VIEW_DONE_LINGER_MS = 30_000
/**
 * 画中画开着却看不见（卡片都没画面、四个角都放不下）这么久之后，顶栏才出「操控中」。
 * **无依据**（1 秒，按观感调）：每次新出卡片要等零点几秒的第一帧，不等就会每次开始操控时闪一下。
 */
export const AGENT_VIEW_UNSEEN_DELAY_MS = 1000

/** 偏好键，全局一份。 */
export const AGENT_VIEW_KEYS = {
  /** 「总是隐藏画中画」，布尔。 */
  alwaysHide: 'agentView.alwaysHide',
  /** 按对话记的显示或隐藏：`{ [sessionId]: 'shown' | 'hidden' }`。 */
  sessions: 'agentView.sessions',
  /** 调过的长边（沿用 width 这个名字），新一轮、重启都保持。 */
  width: 'agentView.width',
  // 旧版本还记过停靠角 `agentView.corner`：现在每次从右上角打开，这个键不读也不写，旧值留在偏好里不清理；这个名字不要拿来记别的。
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

/**
 * 这个会话最近一轮是不是由定时任务发起（插件给的画面源没有轮次，核心按会话最近一轮判）。
 * 最近一轮取最后一条带 `turnId` 的消息所在的轮次，按 `isScheduledTurn` 判；没有带轮次的消息为 false。
 */
export function latestTurnScheduled(messages: readonly Message[]): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const turnId = messages[index]!.turnId
    if (turnId) return isScheduledTurn(messages, turnId)
  }
  return false
}
