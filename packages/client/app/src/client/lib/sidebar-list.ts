/**
 * 侧栏会话列表的结构：有哪些分区、每个分区里依次是什么、哪些收着、后面还有没有。
 *
 * 会话归哪个分区、怎么分批只在这里判断，侧栏照着它画。快捷键与 Shift 多选走的可见顺序（{@link visibleSessionIds}）、定位当前会话时要展开什么
 * （{@link closedAncestors}）都从这份结构得出。纯函数，不读 store，也不依赖 React。
 */

import type { FeatureDefinition, FeatureSessionGroup, FeatureSessionGroups } from '@ftai/plugin-sdk/features'
import type { Project, Session } from '@/types'
import { onRemoteDevice } from './session-location'
import { orderPinnedItems, orderPinnedSessions, pinnedProjectKey, pinnedSessionKey, type PinnedItemKey } from './sidebar-order'
import {
  aggregate,
  attentionRank,
  belongsToAttention,
  countsForAttention,
  groupByDay,
  type Aggregate,
  type DayGroup,
  type SessionState,
  type SidebarOrganization
} from './sidebar-sessions'

/** 每个项目默认展示的会话条数，也是「项目」分区默认展示的项目个数。 */
const PROJECT_PAGE_SIZE = 5
/** 直接放在分区里的会话默认展示的条数。 */
const SECTION_PAGE_SIZE = 10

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
  feature: Pick<FeatureDefinition, 'id' | 'name'>
  groups: FeatureSessionGroups
}
export function sessionGroupSources(
  registrations: readonly { serial: number; feature: Pick<FeatureDefinition, 'id' | 'name' | 'sessionGroups'> }[]
): SessionGroupSource[] {
  return registrations.flatMap(({ serial, feature }) => (feature.sessionGroups ? [{ serial, feature, groups: feature.sessionGroups }] : []))
}

export interface SessionEntry {
  kind: 'session'
  key: PinnedItemKey
  id: string
  state: SessionState
  /** 列在它的设备组之外的远程会话：所在设备的 serverId，画设备标。 */
  device?: string
  /** 「需要处理」视图的副行：所在项目的名字，没有项目时为 null。别的视图没有副行，不带这一项。 */
  projectName?: string | null
}
export interface GroupEntry {
  kind: 'group'
  /** 在 {@link SidebarExpansion.groups} 里的键。 */
  key: string
  open: boolean
  source: SessionGroupSource
  groupId: string
  entries: readonly SessionEntry[]
}
export interface ProjectEntry {
  kind: 'project'
  /** 也是在 `collapsed` 里的键。 */
  key: PinnedItemKey
  open: boolean
  project: Project
  /** 列在它的设备组之外的远程项目：所在设备的 serverId。 */
  device?: string
  offline: boolean
  /** 项目里全部会话的聚合状态，没列出来的也算。 */
  aggregate: Aggregate
  entries: readonly (GroupEntry | SessionEntry)[]
  more: SidebarMore | null
}
/**
 * 后面还有没列出来的：交给侧栏状态的 `showMore` 就多列一批。`shown` 是已经列出的条数；
 * `auto` 的批次在滚动区末尾，滚到附近自动加载。
 */
export type SidebarMore = { kind: 'sessions'; key: string; size: number; shown: number; auto: boolean } | { kind: 'projects' }
/** 分区里连续的一段。`sort` 说明段内能怎么拖着排：置顶的混排，项目只在同一台设备内互换；没连上的设备上的不能拖。 */
export interface SidebarBlock {
  key: string
  sort: 'pinned' | 'project' | null
  entries: readonly (ProjectEntry | SessionEntry)[]
}
interface SectionBase {
  kind: 'section'
  id: string
  /** 在 `collapsed` 里的键。 */
  key: string
  open: boolean
  collapsible: boolean
  /** 分区头粘在滚动区顶部（「需要处理」视图）。 */
  sticky: boolean
  /** 分区里全部会话的聚合状态，收起时画在分区头上。 */
  aggregate: Aggregate
  blocks: readonly SidebarBlock[]
  more: SidebarMore | null
}
export type SidebarSection = SectionBase &
  (
    | { type: 'pinned' | 'projects' | 'chats' | 'recent' | 'local' }
    /** `clearable`：有读过了还留在原位的会话，可以清掉。 */
    | { type: 'attention'; clearable: boolean }
    | { type: 'day'; day: DayGroup<Session>['kind']; dayStart: number }
    /** `empty`：这台设备上没有任何项目与会话；都挪到了置顶里的不算空。 */
    | { type: 'device'; serverId: string; empty: boolean }
  )
export interface SidebarList {
  sections: readonly SidebarSection[]
  /** 待处理与未读的会话数，头部的「需要处理」开关上用；收起与没列出来的也算。 */
  attentionCount: number
}

export interface SidebarListInput {
  /** 列在侧栏里的会话，已按置顶在前、最近发送在前排好。 */
  sessions: readonly Session[]
  projects: readonly Project[]
  pinnedOrder: readonly PinnedItemKey[]
  /** 加过的远程设备，按显示顺序；`ready` 是连上了。 */
  devices: readonly { serverId: string; ready: boolean }[]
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
function splitGroups(sessions: readonly Session[], sources: readonly SessionGroupSource[]) {
  const grouped = new Map<string, { key: string; source: SessionGroupSource; group: FeatureSessionGroup; sessions: Session[] }>(),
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
  return { loose, groups: [...grouped.values()].sort((a, b) => b.group.createdAt - a.group.createdAt) }
}

export function buildSidebarList(input: SidebarListInput): SidebarList {
  const { sessions, stateOf } = input
  return {
    sections: input.attention ? attentionSections(input) : organizedSections(input),
    attentionCount: sessions.filter(({ id }) => !stateOf(id).offline && countsForAttention(stateOf(id).status)).length
  }
}

/** 各种排法共用的零件。 */
function parts({ attention, collapsed, currentId, expansion, stateOf }: SidebarListInput) {
  return {
    section(id: string, collapsible = true) {
      const key = `section:${id}`
      return { kind: 'section' as const, id, key, open: !collapsible || !collapsed.has(key), collapsible, sticky: attention }
    },
    session: (session: Session, fields?: Pick<SessionEntry, 'device' | 'projectName'>): SessionEntry => ({
      kind: 'session',
      key: pinnedSessionKey(session.id),
      id: session.id,
      state: stateOf(session.id),
      ...fields
    }),
    /** 分批列出：`key` 是在 `expansion.limits` 里的键，`size` 是默认条数。 */
    page(key: string, items: readonly Session[], size: number, auto = false) {
      const shown = visibleSlice(items, expansion.limits[key] ?? size, (session) => session.id === currentId)
      const more: SidebarMore | null = shown.length < items.length ? { kind: 'sessions', key, size, shown: shown.length, auto } : null
      return { shown, more }
    },
    summarize: (items: readonly Session[]) => aggregate(items.map((session) => stateOf(session.id)))
  }
}
const sessionBlocks = (entries: readonly SessionEntry[]): SidebarBlock[] =>
  entries.length ? [{ key: 'sessions', sort: null, entries }] : []

/** 「需要处理」视图：需要处理 → 置顶 → 今天 → 昨天 → 具体星期几 → 更早（对齐 Codex Priority 视图）；一条会话只列在最先收它的分区。 */
function attentionSections(input: SidebarListInput): SidebarSection[] {
  const { sessions, stateOf } = input
  const { section, session: entryOf, page } = parts(input)
  const projectNames = new Map(input.projects.map((project) => [project.id, project.name]))
  const blocks = (items: readonly Session[]) =>
    sessionBlocks(
      items.map((session) =>
        entryOf(session, { device: session.device, projectName: (session.projectId && projectNames.get(session.projectId)) || null })
      )
    )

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

  const result: SidebarSection[] = [
    {
      ...section('attention', false),
      type: 'attention',
      clearable: attention.some(({ id }) => !belongsToAttention(stateOf(id).status)),
      aggregate: null,
      blocks: blocks(attention),
      more: null
    }
  ]
  if (pinned.length) result.push({ ...section('pinned'), type: 'pinned', aggregate: null, blocks: blocks(pinned), more: null })
  for (const day of days) {
    const { shown, more } = day.kind === 'earlier' ? page('attention:earlier', day.items, SECTION_PAGE_SIZE, true) : { shown: day.items, more: null }
    result.push({ ...section(day.key, false), type: 'day', day: day.kind, dayStart: day.dayStart, aggregate: null, blocks: blocks(shown), more })
  }
  return result
}

/** 按项目、按设备与单一列表。 */
function organizedSections(input: SidebarListInput): SidebarSection[] {
  const { sessions, projects, currentId, stateOf, collapsed, expansion, devices } = input
  const { section, session: entryOf, page, summarize } = parts(input)
  const unpinned = sessions.filter((session) => !session.pinned)
  const loose = unpinned.filter((session) => !session.projectId)
  const byProject = new Map<string, Session[]>()
  for (const session of unpinned) {
    if (!session.projectId) continue
    const own = byProject.get(session.projectId)
    if (own) own.push(session)
    else byProject.set(session.projectId, [session])
  }
  const sessionsOf = (project: Project) => byProject.get(project.id) ?? []
  const connected = new Set(devices.filter((device) => device.ready).map((device) => device.serverId))
  // 离开了设备组的会话与项目带设备标；组内的不带，设备名已经在组头上。
  const tagged = (session: Session) => entryOf(session, { device: session.device })

  const projectEntry = (project: Project, tag: boolean): ProjectEntry => {
    const key = pinnedProjectKey(project.id),
      split = splitGroups(sessionsOf(project), input.groupSources),
      { shown, more } = page(key, split.loose, PROJECT_PAGE_SIZE)
    return {
      kind: 'project',
      key,
      open: !collapsed.has(key),
      project,
      device: tag ? project.device : undefined,
      offline: project.device !== undefined && !connected.has(project.device),
      aggregate: summarize(sessionsOf(project)),
      entries: [
        ...split.groups.map(({ key, source, group, sessions }): GroupEntry => ({
          kind: 'group',
          key,
          open: expansion.groups[key] ?? source.groups.defaultOpen(group.id),
          source,
          groupId: group.id,
          entries: source.groups.orderSessions(group.id, sessions).map((session) => entryOf(session))
        })),
        ...shown.map((session) => entryOf(session))
      ],
      more
    }
  }
  /** 项目按设备分段：顺序由各台宿主自己维护，只能在同一台设备内互换。 */
  const projectBlocks = (items: readonly Project[], tag: boolean): SidebarBlock[] => {
    const byDevice = new Map<string | undefined, ProjectEntry[]>()
    for (const project of items) byDevice.set(project.device, [...(byDevice.get(project.device) ?? []), projectEntry(project, tag)])
    return [...byDevice].map(([device, entries]) => ({
      key: `projects:${device ?? 'local'}`,
      sort: device === undefined || connected.has(device) ? 'project' : null,
      entries
    }))
  }

  const result: SidebarSection[] = []
  const pinnedSessions = sessions.filter((session) => session.pinned),
    pinnedProjects = projects.filter((project) => project.pinned),
    pinned = orderPinnedItems(input.pinnedOrder, pinnedSessions, pinnedProjects)
  if (pinned.length)
    result.push({
      ...section('pinned'),
      type: 'pinned',
      aggregate: summarize([...pinnedSessions, ...pinnedProjects.flatMap(sessionsOf)]),
      blocks: [
        { key: 'pinned', sort: 'pinned', entries: pinned.map((item) => (item.kind === 'session' ? tagged(item.session) : projectEntry(item.project, true))) }
      ],
      more: null
    })

  if (input.organization === 'list') {
    // 已经列在置顶项目下的会话不再列一遍，否则同一条会话出现两行，按顺序切换也会绕回前一处。
    const inPinned = new Set(pinnedProjects.map((project) => project.id)),
      recent = unpinned.filter((session) => !session.projectId || !inPinned.has(session.projectId)),
      { shown, more } = page('list:chats', recent, SECTION_PAGE_SIZE, true)
    result.push({ ...section('chats'), type: 'recent', aggregate: summarize(recent), blocks: sessionBlocks(shown.map(tagged)), more })
    return result
  }

  const normal = projects.filter((project) => !project.pinned)
  // 存着「按设备」而设备都移除了：按项目显示，不改写偏好。
  if (input.organization === 'device' && devices.length) {
    const deviceSection = (id: string, belongs: (item: Project | Session) => boolean) => {
      const own = normal.filter(belongs),
        chats = loose.filter(belongs),
        { shown, more } = page(`device:${id}`, chats, SECTION_PAGE_SIZE)
      return {
        ...section(`device:${id}`),
        aggregate: summarize([...own.flatMap(sessionsOf), ...chats]),
        blocks: [...projectBlocks(own, false), ...sessionBlocks(shown.map((session) => entryOf(session)))],
        more
      }
    }
    result.push({ ...deviceSection('local', (item) => !onRemoteDevice(item)), type: 'local' })
    for (const { serverId } of devices) {
      const belongs = (item: Project | Session) => item.device === serverId
      result.push({ ...deviceSection(serverId, belongs), type: 'device', serverId, empty: !normal.some(belongs) && !unpinned.some(belongs) })
    }
    return result
  }

  // 「项目」只列前几个；截断之外的项目，含当前会话或有待处理、未读、运行中会话的照常列出，只多出一个时全部列出。
  const important = (project: Project) =>
    sessionsOf(project).some(({ id }) => id === currentId || (!stateOf(id).offline && stateOf(id).status !== 'idle'))
  const short = normal.filter((project, index) => index < PROJECT_PAGE_SIZE || important(project))
  const shownProjects = expansion.allProjects || normal.length - short.length <= 1 ? normal : short
  const { shown, more } = page('chats', loose, SECTION_PAGE_SIZE, true)
  result.push(
    {
      ...section('projects'),
      type: 'projects',
      aggregate: summarize(normal.flatMap(sessionsOf)),
      blocks: projectBlocks(shownProjects, true),
      more: shownProjects.length < normal.length ? { kind: 'projects' } : null
    },
    { ...section('chats'), type: 'chats', aggregate: summarize(loose), blocks: sessionBlocks(shown.map(tagged)), more }
  )
  return result
}

type Fold = SidebarSection | ProjectEntry | GroupEntry
const childrenOf = (fold: Fold): readonly (Fold | SessionEntry)[] =>
  fold.kind === 'section' ? fold.blocks.flatMap((block) => block.entries) : fold.entries

/** 此刻看得见的会话，按显示顺序；收起的分区、项目与功能分组里的不算。 */
export function visibleSessionIds(list: SidebarList): string[] {
  const visit = (entry: Fold | SessionEntry): string[] =>
    entry.kind === 'session' ? [entry.id] : entry.open ? childrenOf(entry).flatMap(visit) : []
  return list.sections.flatMap(visit)
}

/** 要让这条会话露出来得展开的各层，从外到内，已展开的不列；列表里没有这条会话时返回 null。 */
export function closedAncestors(list: SidebarList, sessionId: string): Fold[] | null {
  const find = (entries: readonly (Fold | SessionEntry)[]): Fold[] | null => {
    for (const entry of entries) {
      if (entry.kind === 'session') {
        if (entry.id === sessionId) return []
        continue
      }
      const inner = find(childrenOf(entry))
      if (inner) return entry.open ? inner : [entry, ...inner]
    }
    return null
  }
  return find(list.sections)
}
