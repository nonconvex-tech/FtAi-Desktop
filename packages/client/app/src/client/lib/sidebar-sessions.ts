/**
 * 侧栏会话列表的纯逻辑（docs/features/sidebar-session-list.md）：组织方式、会话状态的优先级、「需要处理」的排序与按天分组。
 * 不读任何 store，状态层与组件各自把当前的事实交进来。
 */

import type { SessionReadState } from '@/types'

/**
 * 未读（docs/features/sidebar-session-list.md「状态优先级与宿主已读算法」）：手动标了未读，或最近一轮结束得比已读时间晚。用户自己停下的一轮（aborted）不算。
 * 宿主不记已读时（没有 readState）不算未读。
 */
export function isUnread(readState: SessionReadState | undefined) {
  if (!readState) return false
  const end = readState.lastTurnEnd
  return readState.markedUnread || (!!end && end.reason !== 'aborted' && end.at > readState.readAt)
}
/** 出错：未读，且最近一轮以错误结束；读过即消失。 */
export function endedInError(readState: SessionReadState | undefined) {
  return isUnread(readState) && readState!.lastTurnEnd?.reason === 'error'
}

/** 侧栏的组织方式：按项目（默认）、按设备、单一列表。 */
export type SidebarOrganization = 'project' | 'device' | 'list'
export const SIDEBAR_ORGANIZATIONS: readonly SidebarOrganization[] = ['project', 'device', 'list']
export function isSidebarOrganization(value: unknown): value is SidebarOrganization {
  return typeof value === 'string' && (SIDEBAR_ORGANIZATIONS as readonly string[]).includes(value)
}

/**
 * 会话行上的状态，一行只显示一种，按这个顺序取第一个成立的（对齐 Codex：待输入 > 待审批 > 出错 > 运行中 > 未读 > 空闲）。
 * 出错是工作树创建失败，或最近一轮以错误结束且还没读过（endedInError）。
 */
export type SessionStatus = 'question' | 'approval' | 'error' | 'running' | 'unread' | 'idle'
const ORDER: readonly SessionStatus[] = ['question', 'approval', 'error', 'running', 'unread', 'idle']

export interface SessionStatusFacts {
  approval: boolean
  question: boolean
  error: boolean
  running: boolean
  unread: boolean
}
export function sessionStatus(facts: SessionStatusFacts): SessionStatus {
  return ORDER.find((status) => status === 'idle' || facts[status]) ?? 'idle'
}

/** 计进头部数字的「待处理」：要用户动手的三种。 */
export function isPending(status: SessionStatus) {
  return status === 'question' || status === 'approval' || status === 'error'
}
/** 头部「需要处理」开关上的数字：待处理与未读，运行中不计。 */
export function countsForAttention(status: SessionStatus) {
  return isPending(status) || status === 'unread'
}
/** 进「需要处理」分区的：待处理、未读与运行中。 */
export function belongsToAttention(status: SessionStatus) {
  return status !== 'idle'
}

/**
 * 侧栏看到的一条会话的状态；没连上的设备上的会话不显示状态，也不进「需要处理」。
 * `fallbackStatus`：当前激活行隐藏「待输入」药丸时回落的次优状态（对齐 Codex）。
 */
export interface SessionState {
  status: SessionStatus
  offline: boolean
  fallbackStatus?: SessionStatus
}
export const IDLE_STATE: SessionState = { status: 'idle', offline: false }

/** 折叠后的组头与项目行直接显示组内最高优先级的单个状态（对齐 Codex：待输入 > 待审批 > 出错 > 运行中 > 未读）。 */
export type Aggregate = Exclude<SessionStatus, 'idle'> | null
const AGGREGATE_ORDER: readonly Exclude<SessionStatus, 'idle'>[] = ['question', 'approval', 'error', 'running', 'unread']
export function aggregate(states: Iterable<SessionState>): Aggregate {
  let best = AGGREGATE_ORDER.length
  for (const state of states) {
    if (state.offline || state.status === 'idle') continue
    const index = AGGREGATE_ORDER.indexOf(state.status)
    if (index >= 0 && index < best) {
      best = index
      if (best === 0) break
    }
  }
  return best < AGGREGATE_ORDER.length ? AGGREGATE_ORDER[best]! : null
}

/** 「需要处理」分区内先按状态分档（待输入、待审批、出错、未读、运行中），同档按最近发送时间倒序。 */
const ATTENTION_ORDER: readonly SessionStatus[] = ['question', 'approval', 'error', 'unread', 'running', 'idle']
export function attentionRank(status: SessionStatus) {
  return ATTENTION_ORDER.indexOf(status)
}

function startOfDay(ts: number) {
  const date = new Date(ts)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}
function shiftLocalDays(ts: number, deltaDays: number) {
  const date = new Date(ts)
  date.setHours(0, 0, 0, 0)
  date.setDate(date.getDate() + deltaDays)
  return date.getTime()
}
/** 按本地日分到今天、昨天、更早；传入的顺序在各组内保留。 */
export function splitByDay<T extends { updatedAt: number }>(items: readonly T[], now = Date.now()) {
  const today = startOfDay(now)
  const yesterday = shiftLocalDays(now, -1)
  const result = { today: [] as T[], yesterday: [] as T[], earlier: [] as T[] }
  for (const item of items) {
    const day = startOfDay(item.updatedAt)
    if (day >= today) result.today.push(item)
    else if (day === yesterday) result.yesterday.push(item)
    else result.earlier.push(item)
  }
  return result
}

export interface DayGroup<T> {
  key: string
  kind: 'today' | 'yesterday' | 'weekday' | 'earlier'
  dayStart: number
  items: T[]
}

/**
 * 「需要处理」视图的按日分组（对齐 Codex Priority 视图）：
 * 今天 → 昨天 → 近 7 天内按各自星期几分桶 → 7 天前合入「更早」。传入的顺序在各组内保留。
 */
export function groupByDay<T extends { updatedAt: number }>(items: readonly T[], now = Date.now()): DayGroup<T>[] {
  const today = startOfDay(now)
  const yesterday = shiftLocalDays(now, -1)
  const weekCutoff = shiftLocalDays(now, -6)
  const byKey = new Map<string, DayGroup<T>>()
  const ordered: DayGroup<T>[] = []
  const push = (key: string, kind: DayGroup<T>['kind'], dayStart: number, item: T) => {
    let group = byKey.get(key)
    if (!group) {
      group = { key, kind, dayStart, items: [] }
      byKey.set(key, group)
      ordered.push(group)
    }
    group.items.push(item)
  }
  for (const item of items) {
    const day = startOfDay(item.updatedAt)
    if (day >= today) push('today', 'today', today, item)
    else if (day === yesterday) push('yesterday', 'yesterday', yesterday, item)
    else if (day >= weekCutoff) push(`day:${day}`, 'weekday', day, item)
    else push('earlier', 'earlier', 0, item)
  }
  return ordered
}

/**
 * Shift 点击的范围：从锚点到目标在可见顺序里的闭区间。锚点不在可见行里时只选目标。
 * `selectable` 排除不能被选的行（没连上的设备上的会话）。
 */
export function rangeBetween(order: readonly string[], anchor: string | null, target: string, selectable: (id: string) => boolean) {
  const from = anchor === null ? -1 : order.indexOf(anchor),
    to = order.indexOf(target)
  if (from < 0 || to < 0) return selectable(target) ? [target] : []
  const [start, end] = from <= to ? [from, to] : [to, from]
  return order.slice(start, end + 1).filter(selectable)
}

/** 在可见顺序里从当前会话往前或往后走一步，首尾相接；当前会话不在其中时从头（或尾）开始。 */
export function stepIn(order: readonly string[], current: string | null, delta: 1 | -1) {
  if (!order.length) return null
  const index = current === null ? -1 : order.indexOf(current)
  if (index < 0) return order[delta > 0 ? 0 : order.length - 1]!
  return order[(index + delta + order.length) % order.length]!
}
