/**
 * 侧边栏手动排序的纯逻辑（docs/features/sidebar-session-list.md）：
 * - 置顶区支持置顶对话与置顶项目混排，持久化键统一带 `session:` / `project:` 前缀；
 * - 项目区支持同设备内项目拖拽排序，并在默认前 5 个截断分页时精确换算宿主 `workspace.insertBefore` 锚点。
 */

import type { Project, Session } from '@/types'

export type PinnedItemKey = `session:${string}` | `project:${string}`

export type PinnedItem =
  | { key: PinnedItemKey; kind: 'session'; session: Session }
  | { key: PinnedItemKey; kind: 'project'; project: Project }

export function pinnedSessionKey(id: string): PinnedItemKey {
  return `session:${id}`
}

export function pinnedProjectKey(id: string): PinnedItemKey {
  return `project:${id}`
}

export function isPinnedItemKey(value: unknown): value is PinnedItemKey {
  if (typeof value !== 'string') return false
  if (value.startsWith('session:')) return value.length > 'session:'.length
  if (value.startsWith('project:')) return value.length > 'project:'.length
  return false
}

/** 从本机偏好读回置顶混排顺序：过滤非法项并去重，保持原相对顺序。 */
export function sanitizePinnedOrder(raw: unknown): PinnedItemKey[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<PinnedItemKey>()
  const result: PinnedItemKey[] = []
  for (const item of raw) {
    if (!isPinnedItemKey(item) || seen.has(item)) continue
    seen.add(item)
    result.push(item)
  }
  return result
}

/**
 * 置顶区默认展示顺序（首次升级或尚未形成手动顺序时使用）：
 * 置顶对话在前（沿用传入的 `updatedAt` 倒序），置顶项目在后（沿用项目列表顺序）。
 */
export function defaultPinnedOrder(
  pinnedSessions: readonly Pick<Session, 'id'>[],
  pinnedProjects: readonly Pick<Project, 'id'>[]
): PinnedItemKey[] {
  return [
    ...pinnedSessions.map((s) => pinnedSessionKey(s.id)),
    ...pinnedProjects.map((p) => pinnedProjectKey(p.id))
  ]
}

/**
 * 将持久化顺序与当前实际置顶的会话、项目合并为渲染用的混排列表：
 * - 尚未保存过顺序（`savedOrder` 为空）时沿用默认顺序（置顶对话在上、置顶项目在下）；
 * - 已有顺序时：未记录在 `savedOrder` 中的新增置顶项排在最前，已有项严格按 `savedOrder` 排列，
 *   因此已置顶对话再次发送消息（`updatedAt` 变化）不会打乱手动顺序。
 */
export function orderPinnedItems(
  savedOrder: readonly PinnedItemKey[],
  pinnedSessions: readonly Session[],
  pinnedProjects: readonly Project[]
): PinnedItem[] {
  if (!pinnedSessions.length && !pinnedProjects.length) return []
  if (!savedOrder.length) {
    return [
      ...pinnedSessions.map((session): PinnedItem => ({ key: pinnedSessionKey(session.id), kind: 'session', session })),
      ...pinnedProjects.map((project): PinnedItem => ({ key: pinnedProjectKey(project.id), kind: 'project', project }))
    ]
  }
  const byKey = new Map<PinnedItemKey, PinnedItem>()
  for (const session of pinnedSessions) {
    const key = pinnedSessionKey(session.id)
    byKey.set(key, { key, kind: 'session', session })
  }
  for (const project of pinnedProjects) {
    const key = pinnedProjectKey(project.id)
    byKey.set(key, { key, kind: 'project', project })
  }
  const savedSet = new Set(savedOrder)
  const fresh: PinnedItem[] = []
  for (const session of pinnedSessions) {
    const key = pinnedSessionKey(session.id)
    if (!savedSet.has(key)) fresh.push(byKey.get(key)!)
  }
  for (const project of pinnedProjects) {
    const key = pinnedProjectKey(project.id)
    if (!savedSet.has(key)) fresh.push(byKey.get(key)!)
  }
  const ordered: PinnedItem[] = [...fresh]
  for (const key of savedOrder) {
    const item = byKey.get(key)
    if (item) ordered.push(item)
  }
  return ordered
}

/** 仅提取置顶会话的顺序（供「需要处理」视图的置顶分区复用，保持与普通视图一致）。 */
export function orderPinnedSessions(
  savedOrder: readonly PinnedItemKey[],
  pinnedSessions: readonly Session[]
): Session[] {
  if (!savedOrder.length || pinnedSessions.length <= 1) return [...pinnedSessions]
  const byKey = new Map<PinnedItemKey, Session>()
  for (const session of pinnedSessions) byKey.set(pinnedSessionKey(session.id), session)
  const savedSet = new Set(savedOrder)
  const result: Session[] = []
  for (const session of pinnedSessions) {
    if (!savedSet.has(pinnedSessionKey(session.id))) result.push(session)
  }
  for (const key of savedOrder) {
    const session = byKey.get(key)
    if (session) result.push(session)
  }
  return result
}

/**
 * 在置顶区拖拽重排：把 `activeKey` 移至 `overKey` 所在位置，并保留 `savedOrder` 中暂不可见的键
 * （例如尚未重连的远程设备上的置顶项），避免重连后丢失其顺序。
 */
export function reorderPinnedOrder(
  savedOrder: readonly PinnedItemKey[],
  visibleKeys: readonly PinnedItemKey[],
  activeKey: PinnedItemKey,
  overKey: PinnedItemKey
): PinnedItemKey[] {
  const oldVisible = visibleKeys.indexOf(activeKey)
  const newVisible = visibleKeys.indexOf(overKey)
  if (activeKey === overKey || oldVisible < 0 || newVisible < 0) return [...savedOrder]

  // 先把当前可见项补齐进完整基线，未落盘的新项排在最前，与渲染顺序一致。
  let baseline: PinnedItemKey[]
  if (!savedOrder.length) {
    baseline = [...visibleKeys]
  } else {
    const savedSet = new Set(savedOrder)
    const missing = visibleKeys.filter((key) => !savedSet.has(key))
    baseline = [...missing, ...savedOrder]
  }
  const withoutActive = baseline.filter((key) => key !== activeKey)
  const overIndex = withoutActive.indexOf(overKey)
  if (overIndex < 0) return [...savedOrder]
  // 向前拖插到目标前，向后拖插到目标后，与 @dnd-kit/sortable 的 arrayMove 视觉一致。
  const insertAt = oldVisible > newVisible ? overIndex : overIndex + 1
  withoutActive.splice(insertAt, 0, activeKey)
  return withoutActive
}

/**
 * 乐观更新同设备项目顺序（与宿主 `workspace.insertBefore` 语义一致）：
 * `beforeProjectId` 给出时插到该同设备项目之前；为 `null` 时插到该设备最后一个项目之后，不跨设备越界。
 */
export function moveProjectWithinDevice<T extends { id: string; device?: string }>(
  projects: readonly T[],
  projectId: string,
  beforeProjectId: string | null
): T[] {
  const fromIndex = projects.findIndex((p) => p.id === projectId)
  if (fromIndex < 0) return [...projects]
  const target = projects[fromIndex]!
  if (beforeProjectId === projectId) return [...projects]
  if (beforeProjectId !== null) {
    const anchor = projects.find((p) => p.id === beforeProjectId)
    if (!anchor || anchor.device !== target.device) return [...projects]
  }
  const without = projects.filter((p) => p.id !== projectId)
  let insertAt: number
  if (beforeProjectId !== null) {
    insertAt = without.findIndex((p) => p.id === beforeProjectId)
    if (insertAt < 0) return [...projects]
  } else {
    // 找不到同设备后续项时，插在同设备最后一项之后（而非整个跨设备列表末尾）。
    let lastSameDevice = -1
    for (let i = 0; i < without.length; i++) {
      if (without[i]!.device === target.device) lastSameDevice = i
    }
    insertAt = lastSameDevice >= 0 ? lastSameDevice + 1 : fromIndex
  }
  const next = [...without]
  next.splice(insertAt, 0, target)
  return next
}

/**
 * 将项目区拖拽的 `(activeId, overId)` 换算为宿主 `workspace.insertBefore` 的锚点 `beforeProjectId`。
 * 列表受默认前 5 个项目分页截断时，向后拖到可见末项仍以完整同设备未置顶列表中的后继项目作锚点，
 * 避免拖到可见末尾后项目意外掉出截断区。
 */
export function resolveProjectInsertBefore(
  allDeviceProjectIds: readonly string[],
  visibleDeviceProjectIds: readonly string[],
  activeId: string,
  overId: string
): { changed: boolean; beforeProjectId: string | null } {
  if (activeId === overId) return { changed: false, beforeProjectId: null }
  const oldVisible = visibleDeviceProjectIds.indexOf(activeId)
  const newVisible = visibleDeviceProjectIds.indexOf(overId)
  if (oldVisible < 0 || newVisible < 0) return { changed: false, beforeProjectId: null }
  if (!allDeviceProjectIds.includes(activeId) || !allDeviceProjectIds.includes(overId)) {
    return { changed: false, beforeProjectId: null }
  }
  if (oldVisible > newVisible) {
    return { changed: true, beforeProjectId: overId }
  }
  const withoutActive = allDeviceProjectIds.filter((id) => id !== activeId)
  const overIndex = withoutActive.indexOf(overId)
  if (overIndex < 0) return { changed: false, beforeProjectId: null }
  return { changed: true, beforeProjectId: withoutActive[overIndex + 1] ?? null }
}
