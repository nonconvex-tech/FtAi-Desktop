import { describe, expect, it } from 'vitest'
import {
  INITIAL_EXPANSION,
  buildSidebarList,
  closedAncestors,
  visibleSessionIds,
  visibleSlice,
  type ProjectEntry,
  type SessionGroupSource,
  type SidebarList,
  type SidebarListInput
} from '@/lib/sidebar-list'
import { IDLE_STATE, type SessionState } from '@/lib/sidebar-sessions'
import type { Project, Session } from '@/types'

const session = (id: string, fields: Partial<Session> = {}): Session => ({
  id,
  title: id,
  projectId: null,
  updatedAt: 0,
  webSearchEnabled: true,
  ...fields
})
const project = (id: string, fields: Partial<Project> = {}): Project => ({ id, name: id, createdAt: 0, updatedAt: 0, ...fields }) as Project
const many = (count: number, prefix: string, fields: Partial<Session> = {}) =>
  Array.from({ length: count }, (_, index) => session(`${prefix}${index}`, fields))

function build(input: Partial<Omit<SidebarListInput, 'stateOf'>> & { states?: Record<string, SessionState> }) {
  const { states = {}, ...rest } = input
  return buildSidebarList({
    sessions: [],
    projects: [],
    pinnedOrder: [],
    devices: [],
    organization: 'project',
    attention: false,
    attentionKept: new Set(),
    currentId: null,
    collapsed: new Set(),
    expansion: INITIAL_EXPANSION,
    groupSources: [],
    stateOf: (id) => states[id] ?? IDLE_STATE,
    ...rest
  })
}
const unread: SessionState = { status: 'unread', offline: false }
const keys = (list: SidebarList) => list.sections.map((section) => section.key)
const closed = (list: SidebarList, id: string) => closedAncestors(list, id)?.map((fold) => fold.key)

describe('visibleSlice', () => {
  it('超出首批两条及以上时只展示首批；只多出一条时全部展示', () => {
    expect(visibleSlice([1, 2, 3, 4, 5, 6, 7], 5)).toEqual([1, 2, 3, 4, 5])
    expect(visibleSlice([1, 2, 3, 4, 5, 6], 5)).toEqual([1, 2, 3, 4, 5, 6])
    expect(visibleSlice([1, 2, 3], 5)).toEqual([1, 2, 3])
  })
  it('当前会话落在分页之后时附在末尾；若此后仅剩一条则一并展示', () => {
    expect(visibleSlice([1, 2, 3, 4, 5, 6, 7, 8], 5, (n) => n === 8)).toEqual([1, 2, 3, 4, 5, 8])
    expect(visibleSlice([1, 2, 3, 4, 5, 6, 7], 5, (n) => n === 7)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })
})

describe('各视图的分区', () => {
  const sessions = [
    session('pin', { pinned: true }),
    session('in-pinned', { projectId: 'pinned' }),
    session('in-normal', { projectId: 'normal' }),
    session('remote', { device: 'd1' }),
    session('loose')
  ]
  const projects = [project('pinned', { pinned: true }), project('normal')]

  it('按项目：置顶、项目、对话，会话各列一次', () => {
    const list = build({ sessions, projects })
    expect(keys(list)).toEqual(['section:pinned', 'section:projects', 'section:chats'])
    expect(visibleSessionIds(list)).toEqual(['pin', 'in-pinned', 'in-normal', 'remote', 'loose'])
  })
  it('按设备：本机与每台设备各一组；设备都移除了就按项目', () => {
    const list = build({ sessions, projects, organization: 'device', devices: [{ serverId: 'd1', ready: true }] })
    expect(keys(list)).toEqual(['section:pinned', 'section:device:local', 'section:device:d1'])
    expect(visibleSessionIds(list)).toEqual(['pin', 'in-pinned', 'in-normal', 'loose', 'remote'])
    expect(keys(build({ sessions, projects, organization: 'device' }))).toContain('section:projects')
  })
  it('单一列表：置顶项目下的会话不在「最近对话」里再列一遍', () => {
    const list = build({ sessions, projects, organization: 'list' })
    expect(keys(list)).toEqual(['section:pinned', 'section:chats'])
    expect(visibleSessionIds(list)).toEqual(['pin', 'in-pinned', 'in-normal', 'remote', 'loose'])
  })
  it('需要处理：没连上的设备上的不进，读过的在清除前留在原位，其余按天分组', () => {
    const now = Date.now()
    const list = build({
      attention: true,
      sessions: [session('pin', { pinned: true, updatedAt: now }), ...['new', 'read', 'offline', 'idle'].map((id) => session(id, { updatedAt: now }))],
      attentionKept: new Set(['read']),
      states: { new: unread, offline: { status: 'unread', offline: true } }
    })
    expect(keys(list)).toEqual(['section:attention', 'section:pinned', 'section:today'])
    expect(visibleSessionIds(list)).toEqual(['new', 'read', 'pin', 'offline', 'idle'])
  })
})

describe('分页与折叠', () => {
  it('项目只列前几个，有未读或含当前会话的照常列出；展开全部后都列', () => {
    const projects = Array.from({ length: 9 }, (_, index) => project(`p${index}`)),
      sessions = projects.map((item) => session(`s-${item.id}`, { projectId: item.id }))
    const shown = (expansion = INITIAL_EXPANSION) =>
      visibleSessionIds(build({ projects, sessions, currentId: 's-p7', states: { 's-p6': unread }, expansion }))
    expect(shown()).toEqual(['s-p0', 's-p1', 's-p2', 's-p3', 's-p4', 's-p6', 's-p7'])
    expect(shown({ ...INITIAL_EXPANSION, allProjects: true })).toHaveLength(9)
  })
  it('「展开显示」按批次各记各的条数', () => {
    const input = { projects: [project('p')], sessions: [...many(20, 'in', { projectId: 'p' }), ...many(20, 'loose')] }
    expect(visibleSessionIds(build(input))).toHaveLength(5 + 10)
    expect(visibleSessionIds(build({ ...input, expansion: { ...INITIAL_EXPANSION, limits: { 'project:p': 15 } } }))).toHaveLength(15 + 10)
  })
})

describe('画列表要用的信息', () => {
  const entriesOf = (list: SidebarList, id: string) =>
    list.sections.find((section) => section.id === id)!.blocks.flatMap((block) => block.entries)

  it('分批：给出还有没有、已列多少；末尾的批次自动加载，项目里的不自动', () => {
    const list = build({ projects: [project('p')], sessions: [...many(20, 'in', { projectId: 'p' }), ...many(20, 'loose')] })
    expect(list.sections.map((section) => section.more)).toEqual([null, { kind: 'sessions', key: 'chats', size: 10, shown: 10, auto: true }])
    expect((entriesOf(list, 'projects')[0] as ProjectEntry).more).toEqual({ kind: 'sessions', key: 'project:p', size: 5, shown: 5, auto: false })
    expect(build({ projects: Array.from({ length: 9 }, (_, index) => project(`p${index}`)) }).sections[0]!.more).toEqual({ kind: 'projects' })
  })
  it('聚合状态算上没列出来的会话；头部数字不计没连上的设备', () => {
    const list = build({
      projects: [project('p')],
      sessions: many(20, 's', { projectId: 'p' }),
      states: { s19: unread, s0: { status: 'question', offline: true } }
    })
    expect(list.sections[0]!.aggregate).toBe('unread')
    expect((entriesOf(list, 'projects')[0] as ProjectEntry).aggregate).toBe('unread')
    expect(list.attentionCount).toBe(1)
  })
  it('设备标只给离开设备组的；没连上的设备上的项目不能拖', () => {
    const input = {
      projects: [project('here'), project('there', { device: 'd1' })],
      sessions: [session('remote', { device: 'd1' })],
      devices: [{ serverId: 'd1', ready: false }]
    }
    const byProject = build(input)
    expect(entriesOf(byProject, 'projects')).toMatchObject([{ offline: false }, { device: 'd1', offline: true }])
    expect(byProject.sections[0]!.blocks.map((block) => block.sort)).toEqual(['project', null])
    expect(entriesOf(byProject, 'chats')).toMatchObject([{ device: 'd1' }])
    const inGroup = entriesOf(build({ ...input, organization: 'device' }), 'device:d1')
    expect(inGroup.map((entry) => [entry.key, entry.device])).toEqual([['project:there', undefined], ['session:remote', undefined]])
  })
  it('设备组：项目与会话都在置顶里时不算空', () => {
    const input = { organization: 'device' as const, devices: [{ serverId: 'd1', ready: true }] }
    const device = (list: SidebarList) => list.sections.find((section) => section.type === 'device')
    expect(device(build(input))).toMatchObject({ empty: true, blocks: [] })
    const pinned = { projects: [project('p', { device: 'd1', pinned: true })], sessions: [session('s', { device: 'd1', projectId: 'p' })] }
    expect(device(build({ ...input, ...pinned }))).toMatchObject({ empty: false, blocks: [] })
  })
  it('「需要处理」：副行写项目名，没有项目时为 null；有读过还留着的才能清', () => {
    const input = { attention: true, projects: [project('p')], sessions: [session('in', { projectId: 'p' }), session('loose')], states: { in: unread } }
    const list = build(input)
    expect(entriesOf(list, 'attention')).toMatchObject([{ id: 'in', projectName: 'p' }])
    expect(list.sections[1]!.blocks[0]!.entries).toMatchObject([{ id: 'loose', projectName: null }])
    expect(list.sections[0]).toMatchObject({ clearable: false })
    expect(build({ ...input, attentionKept: new Set(['loose']) }).sections[0]).toMatchObject({ clearable: true })
  })
})

describe('closedAncestors', () => {
  const projects = [project('p')],
    sessions = [session('grouped', { projectId: 'p' }), session('plain', { projectId: 'p' }), session('loose')]
  const source: SessionGroupSource = {
    serial: 3,
    groups: {
      load: async () => {},
      groupOf: (id) => (id === 'grouped' ? { id: 'g', createdAt: 1 } : null),
      orderSessions: (_id, items) => [...items],
      defaultOpen: () => false,
      row: () => null
    }
  }

  it('从外到内给出收着的各层，已展开的不列', () => {
    const collapsed = new Set(['section:projects', 'project:p'])
    const list = build({ projects, sessions, collapsed, groupSources: [source] })
    expect(closed(list, 'grouped')).toEqual(['section:projects', 'project:p', '3:g'])
    expect(closed(list, 'plain')).toEqual(['section:projects', 'project:p'])
    expect(closed(list, 'loose')).toEqual([])
    expect(visibleSessionIds(list)).toEqual(['loose'])
  })
  it('功能分组展开后不再列；不在列表里的会话返回 null', () => {
    const list = build({ projects, sessions, groupSources: [source], expansion: { ...INITIAL_EXPANSION, groups: { '3:g': true } } })
    expect(closed(list, 'grouped')).toEqual([])
    expect(closed(list, 'missing')).toBeUndefined()
  })
})
