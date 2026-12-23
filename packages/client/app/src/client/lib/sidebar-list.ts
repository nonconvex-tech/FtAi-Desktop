/**
 * 侧栏会话列表的结构：有哪些分区、每个分区里依次是什么、哪些收着。
 *
 * 会话归哪个分区只在这里判断。快捷键与 Shift 多选走的可见顺序（{@link visibleSessionIds}）、定位当前会话时要展开什么
 * （{@link closedAncestors}）都从这份结构得出。纯函数，不读 store，也不依赖 React。
 */

import type { FeatureSessionGroup, FeatureSessionGroups } from '@ftai/plugin-sdk/features'
import type { Project, Session } from '@/types'
import { onRemoteDevice } from './session-location'
import { orderPinnedItems, orderPinnedSessions, type PinnedItemKey } from './sidebar-order'
import {
  attentionRank,
  belongsToAttention,
  groupByDay,
  type SessionState,
  type SidebarOrganization
} from './sidebar-sessions'

/** 每个项目默认展示的会话条数，也是「项目」分区默认展示的项目个数。 */
export const PROJECT_PAGE_SIZE = 5
/** 直接放在分区里的会话默认展示的条数。 */
export const SECTION_PAGE_SIZE = 10

/** 列表里点开过的内容：只在这次运行里有效，不写进偏好（收起的分区与项目另记在 `collapsed`，那份会保存）。 */
export interface SidebarExpansion {
  /** 点过「展开显示」的批次现在展示多少条；没点过的按默认条数。 */
  limits: Readonly<Record<string, number>>
  /** 「项目」分区已展开全部项目。 */
  allProjects: boolean
  /** 功能分组的开合；没动过的按功能给的默认值。 */
  groups: Readonly<Record<string, boolean>>
}
export const INITIAL_EXPANSION: SidebarExpansion = { limits: {}, allProjects: false, groups: {} }

/** 一个给会话分组的功能；`serial` 是它的注册序号，用来区分不同功能里同名的组。 */
export interface SessionGroupSource {
  serial: number
  groups: FeatureSessionGroups
}
export function sessionGroupSources(
  registrations: readonly { serial: number; feature: { sessionGroups?: FeatureSessionGroups } }[]
): SessionGroupSource[] {
  return registrations.flatMap(({ serial, feature }) => (feature.sessionGroups ? [{ serial, groups: feature.sessionGroups }] : []))
}
export interface SessionGroup {
  /** 在 {@link SidebarExpansion.groups} 里的键。 */
  key: string
  source: SessionGroupSource
  group: FeatureSessionGroup
  sessions: Session[]
}

export interface SessionEntry {
  kind: 'session'
  id: string
}
export interface GroupEntry {
  kind: 'group'
  key: string
  open: boolean
  entries: readonly SessionEntry[]
}
export interface ProjectEntry {
  kind: 'project'
  /** 在 `collapsed` 里的键。 */
  key: string
  open: boolean
  entries: readonly (GroupEntry | SessionEntry)[]
}
export interface SidebarSection {
  kind: 'section'
  /** 在 `collapsed` 里的键。 */
  key: string
  open: boolean
  entries: readonly (ProjectEntry | SessionEntry)[]
}

export interface SidebarListInput {
  /** 列在侧栏里的会话，已按置顶在前、最近发送在前排好。 */
  sessions: readonly Session[]
  projects: readonly Project[]
  pinnedOrder: readonly PinnedItemKey[]
  /** 加过的远程设备（serverId），按显示顺序。 */
  devices: readonly string[]
  organization: SidebarOrganization
  /** 「需要处理」视图开着；这时不看组织方式。 */
  attention: boolean
  /** 在「需要处理」里读过、但还留在原位的会话。 */
  attentionKept: ReadonlySet<string>
  currentId: string | null
  stateOf(id: string): SessionState
  collapsed: ReadonlySet<string>
  expansion: SidebarExpansion
  groupSources: readonly SessionGroupSource[]
}

/**
 * 分批列表的可见部分（对齐 Codex）：超出 `limit` 的条目先不展示；
 * 若 `forced` 命中的条目（如当前打开的会话）落在分页之后，照常附在可见列表末尾；
 * 只多出一条时直接全部展示——为一行单独放一个「展开显示」并不省地方。
 */
export function visibleSlice<T>(items: readonly T[], limit: number, forced?: (item: T) => boolean): readonly T[] {
  if (items.length <= limit) return items
  const base = items.slice(0, limit)
  const extraIndex = forced ? items.findIndex((item, index) => index >= limit && forced(item)) : -1
  const slice = extraIndex >= 0 ? [...base, items[extraIndex]!] : base
  return items.length - slice.length <= 1 ? items : slice
}

/** 把一个项目的会话分进功能认领的组，新建的组在前；一条会话只归第一个认领它的功能，没人认领的留在 `loose`。 */
export function splitGroups(sessions: readonly Session[], sources: readonly SessionGroupSource[]) {
  const grouped = new Map<string, SessionGroup>(),
    loose: Session[] = []
  for (const session of sessions) {
    let claimed = false
    for (const source of sources) {
      const group = source.groups.groupOf(session.id)
      if (!group) continue
      const key = `${source.serial}:${group.id}`,
        entry = grouped.get(key)
      if (entry) entry.sessions.push(session)
      else grouped.set(key, { key, source, group, sessions: [session] })
      claimed = true
      break
    }
    if (!claimed) loose.push(session)
  }
  const groups = [...grouped.values()]
    .sort((a, b) => b.group.createdAt - a.group.createdAt)
    .map((entry) => ({ ...entry, sessions: entry.source.groups.orderSessions(entry.group.id, entry.sessions) }))
  return { loose, groups }
}

export function groupOpen(group: SessionGroup, expansion: SidebarExpansion) {
  return expansion.groups[group.key] ?? group.source.groups.defaultOpen(group.group.id)
}

/** 「单一列表」里的「最近对话」：已经列在置顶项目下的会话不再列一遍，否则同一条会话出现两行，按顺序切换也会绕回前一处。 */
export function recentSessions(unpinned: readonly Session[], projects: readonly Project[]) {
  const pinnedProjects = new Set(projects.filter((project) => project.pinned).map((project) => project.id))
  return unpinned.filter((session) => !session.projectId || !pinnedProjects.has(session.projectId))
}

export function buildSidebarList(input: SidebarListInput): SidebarSection[] {
  const { sessions, projects, currentId, stateOf, collapsed, expansion } = input
  const all = (items: readonly Session[]) => items.map((session): SessionEntry => ({ kind: 'session', id: session.id }))
  const paged = (key: string, items: readonly Session[], size: number) =>
    all(visibleSlice(items, expansion.limits[key] ?? size, (session) => session.id === currentId))
  const section = (id: string, entries: SidebarSection['entries'], collapsible = true): SidebarSection => {
    const key = `section:${id}`
    return { kind: 'section', key, open: !collapsible || !collapsed.has(key), entries }
  }

  if (input.attention) {
    // 需要处理 → 置顶 → 今天 → 昨天 → 具体星期几 → 更早（对齐 Codex Priority 视图）；一条会话只列在最先收它的分区。
    const attention = sessions
      .filter(({ id }) => {
        const state = stateOf(id)
        return !state.offline && (belongsToAttention(state.status) || input.attentionKept.has(id))
      })
      .sort((a, b) => attentionRank(stateOf(a.id).status) - attentionRank(stateOf(b.id).status) || b.updatedAt - a.updatedAt)
    const listed = new Set(attention)
    const rest = sessions.filter((session) => !listed.has(session))
    const pinned = orderPinnedSessions(input.pinnedOrder, rest.filter((session) => session.pinned))
    const days = groupByDay(rest.filter((session) => !session.pinned).sort((a, b) => b.updatedAt - a.updatedAt))
    return [
      section('attention', all(attention), false),
      ...(pinned.length ? [section('pinned', all(pinned))] : []),
      ...days.map((day) =>
        section(day.key, day.kind === 'earlier' ? paged('attention:earlier', day.items, SECTION_PAGE_SIZE) : all(day.items), false)
      )
    ]
  }

  const unpinned = sessions.filter((session) => !session.pinned)
  const loose = unpinned.filter((session) => !session.projectId)
  const byProject = new Map<string, Session[]>()
  for (const session of unpinned) {
    if (!session.projectId) continue
    const own = byProject.get(session.projectId)
    if (own) own.push(session)
    else byProject.set(session.projectId, [session])
  }

  const projectEntry = (project: Project): ProjectEntry => {
    const key = `project:${project.id}`,
      split = splitGroups(byProject.get(project.id) ?? [], input.groupSources)
    return {
      kind: 'project',
      key,
      open: !collapsed.has(key),
      entries: [
        ...split.groups.map((group): GroupEntry => ({
          kind: 'group',
          key: group.key,
          open: groupOpen(group, expansion),
          entries: all(group.sessions)
        })),
        ...paged(key, split.loose, PROJECT_PAGE_SIZE)
      ]
    }
  }

  const pinnedItems = orderPinnedItems(
    input.pinnedOrder,
    sessions.filter((session) => session.pinned),
    projects.filter((project) => project.pinned)
  )
  const pinned = pinnedItems.length
    ? [
        section(
          'pinned',
          pinnedItems.map((item) => (item.kind === 'session' ? { kind: 'session', id: item.session.id } : projectEntry(item.project)))
        )
      ]
    : []

  if (input.organization === 'list')
    return [...pinned, section('chats', paged('list:chats', recentSessions(unpinned, projects), SECTION_PAGE_SIZE))]

  const normal = projects.filter((project) => !project.pinned)
  // 存着「按设备」而设备都移除了：按项目显示，不改写偏好。
  if (input.organization === 'device' && input.devices.length) {
    const deviceSection = (id: string, belongs: (item: Project | Session) => boolean) =>
      section(`device:${id}`, [
        ...normal.filter(belongs).map(projectEntry),
        ...paged(`device:${id}`, loose.filter(belongs), SECTION_PAGE_SIZE)
      ])
    return [
      ...pinned,
      deviceSection('local', (item) => !onRemoteDevice(item)),
      ...input.devices.map((device) => deviceSection(device, (item) => item.device === device))
    ]
  }

  // 「项目」只列前几个；截断之外的项目，含当前会话或有待处理、未读、运行中会话的照常列出，只多出一个时全部列出。
  const important = (project: Project) =>
    (byProject.get(project.id) ?? []).some(({ id }) => {
      const state = stateOf(id)
      return id === currentId || (!state.offline && state.status !== 'idle')
    })
  const shown = normal.filter((project, index) => index < PROJECT_PAGE_SIZE || important(project))
  return [
    ...pinned,
    section('projects', (expansion.allProjects || normal.length - shown.length <= 1 ? normal : shown).map(projectEntry)),
    section('chats', paged('chats', loose, SECTION_PAGE_SIZE))
  ]
}

type Fold = SidebarSection | ProjectEntry | GroupEntry

/** 此刻看得见的会话，按显示顺序；收起的分区、项目与功能分组里的不算。 */
export function visibleSessionIds(list: readonly SidebarSection[]): string[] {
  const visit = (entry: Fold | SessionEntry): string[] =>
    entry.kind === 'session' ? [entry.id] : entry.open ? entry.entries.flatMap(visit) : []
  return list.flatMap(visit)
}

/** 要让这条会话露出来得展开的各层，从外到内，已展开的不列；列表里没有这条会话时返回 null。 */
export function closedAncestors(list: readonly SidebarSection[], sessionId: string): Fold[] | null {
  const find = (entries: readonly (Fold | SessionEntry)[]): Fold[] | null => {
    for (const entry of entries) {
      if (entry.kind === 'session') {
        if (entry.id === sessionId) return []
        continue
      }
      const inner = find(entry.entries)
      if (inner) return entry.open ? inner : [entry, ...inner]
    }
    return null
  }
  return find(list)
}
