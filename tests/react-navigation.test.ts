// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import type { Place } from '@/lib/shell-place'
import type { SidebarServices } from '@/stores/react/sidebar'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createFeatureRegistry } from '@/stores/react/features'
import { createShell } from '@/stores/react/shell'
import { automationServices } from './helpers/react-automations'
import { capabilitiesFixture } from './helpers/react-capabilities'
import { applicationFixture, deferred, hostSession } from './helpers/react-application'
import { settingsFixture } from './helpers/react-settings'
import { panelsFixture } from './helpers/react-panels'
import { viewFeature } from './helpers/view-feature'

const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); vi.unstubAllGlobals() })

const settingsPage = { label: () => '设置', icon: () => null, group: 'integrations', order: 1, component: () => null } as const

/** 首页之外的页面都装上：定时任务、能力中心，加一个托管会话的功能页。 */
async function fixture(shell: Parameters<typeof createShell>[3] = {}) {
  const f = await panelsFixture(cleanup, {}, undefined, { app: { automations: automationServices(applicationFixture()).service, capabilities: capabilitiesFixture().capabilities }, shell })
  // 托管会话的功能页：右栏与主列会话跟着它走，换页时最容易露出中间态。
  f.registry.register({ ...viewFeature('hosted', { session: () => 'b' }), settings: settingsPage })
  return f
}
/** 收集一次操作里订阅者依次看到的位置与主列会话。 */
function watch(f: Awaited<ReturnType<typeof fixture>>, run: () => void) {
  const places: Place[] = [], sessions: (string | null)[] = []
  const stops = [
    f.shell.store.subscribe(place => { places.push(place) }),
    f.panels.store.subscribe((next, before) => { if (next.mainSessionId !== before.mainSessionId) sessions.push(next.mainSessionId) }),
  ]
  run()
  for (const stop of stops) stop()
  return { places, sessions }
}

it('一次导航只变化一次：从盖着设置的功能页去首页，不经过「设置关了还在功能页」', async () => {
  const f = await fixture()
  f.shell.openView('hosted')
  f.shell.openSettings('general')
  const seen = watch(f, () => f.shell.openHome())
  expect(seen.places).toEqual([{ mode: 'work', page: { kind: 'chat' }, settings: null }])
  expect(seen.sessions).toEqual(['a'])
})

it('直接打开设置里的子视图只变化一次，换到别的设置页时子视图收回', async () => {
  const f = await fixture()
  const seen = watch(f, () => f.shell.openSettings('hosted', 'detail'))
  expect(seen.places.map(place => place.settings)).toMatchObject([{ page: 'feature:hosted', detail: 'detail' }])
  f.shell.openSettings('general')
  expect(f.shell.store.getState().settings).toMatchObject({ page: 'general', detail: null })
})

it('设置盖着功能页时撤掉功能：页面与设置一次退回，重新装上不自动恢复', async () => {
  const f = await panelsFixture(cleanup)
  const feature = { ...viewFeature('plain'), settings: settingsPage }
  const remove = f.registry.register(feature)
  f.shell.openView('plain')
  f.shell.openSettings('plain', 'detail')
  const seen = watch(f, remove)
  expect(seen.places).toMatchObject([{ page: { kind: 'chat' }, settings: { page: 'general', detail: null } }])
  f.registry.register(feature)
  expect(f.shell.store.getState()).toMatchObject({ page: { kind: 'chat' }, settings: { page: 'general' } })
})

it('功能在 onOpen 里撤掉自己时不换页', async () => {
  const f = await panelsFixture(cleanup)
  const remove = f.registry.register(viewFeature('gone', { onOpen: () => remove() }))
  expect(f.shell.openView('gone')).toBe(false)
  expect(f.shell.store.getState()).toEqual({ mode: 'work', page: { kind: 'chat' }, settings: null })
})

it('后退回到功能页时恢复它自己的内部位置，关掉的位置跳过', async () => {
  const f = await fixture()
  let tab = '甲'
  const closed = new Set<string>()
  f.registry.register(viewFeature('tabs', { history: { current: () => tab, restore: key => { tab = key }, isRestorable: key => !closed.has(key) } }))
  f.shell.openView('tabs')
  for (const next of ['乙', '丙']) { tab = next; f.registry.invalidate() }
  f.shell.openHome()
  closed.add('丙')
  f.shell.history.back()
  expect(f.shell.store.getState().page).toEqual({ kind: 'feature', id: 'tabs' })
  expect(tab).toBe('乙')
})

it('后退只是揭开设置时，功能页不算重新打开；页内位置变了仍照常打开再恢复', async () => {
  const f = await panelsFixture(cleanup), onOpen = vi.fn()
  let tab = '甲'
  const closed = new Set<string>()
  f.registry.register(viewFeature('tabs', { onOpen, history: { current: () => tab, restore: key => { tab = key }, isRestorable: key => !closed.has(key) } }))
  f.shell.openView('tabs')
  tab = '乙'
  f.registry.invalidate()
  f.shell.openSettings('general')
  onOpen.mockClear()
  f.shell.history.back()
  expect(f.shell.store.getState()).toEqual({ mode: 'work', page: { kind: 'feature', id: 'tabs' }, settings: null })
  expect(tab).toBe('乙')
  expect(onOpen).not.toHaveBeenCalled()
  f.shell.history.back()
  expect(tab).toBe('甲')
  expect(onOpen).toHaveBeenCalledOnce()
})

/** 三类会话快捷键各取一个，`a` 是首页的当前会话。 */
const SHORTCUTS = { 去别的会话: 'nextSession', 改首页当前会话: 'togglePinSession' } as const
it.each([
  ['首页', () => {}, { 去别的会话: true, 改首页当前会话: true }],
  ['功能页', f => { f.shell.openView('hosted') }, { 去别的会话: true, 改首页当前会话: false }],
  ['定时任务', f => { f.shell.openAutomations() }, { 去别的会话: true, 改首页当前会话: false }],
  ['能力中心', f => { f.shell.openCapabilities() }, { 去别的会话: true, 改首页当前会话: false }],
  ['首页盖着设置', f => { f.shell.openSettings('general') }, { 去别的会话: false, 改首页当前会话: false }],
] satisfies [string, (f: Awaited<ReturnType<typeof fixture>>) => void, Record<keyof typeof SHORTCUTS, boolean>][])('会话快捷键在%s的可用性', async (_page, go, expected) => {
  const f = await fixture()
  for (const [name, id] of Object.entries(SHORTCUTS)) {
    f.app.workspace.selectSession('a')
    go(f)
    expect([name, f.app.foundation.keybindings.run(id)]).toEqual([name, expected[name as keyof typeof SHORTCUTS]])
    f.shell.openHome()
  }
})

it('登录、引导页盖着时快捷键不在背后生效，关闭标签页的命令仍能关窗口', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const { app } = await settingsFixture()
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), closeWindow = vi.fn(async () => {}), shell = createShell(app, features, closeWindow, { tips: { features: [], persistence: { get: async (_key, fallback) => fallback, set: async () => {} }, version: '1.0.0' } })
  cleanup.push(() => { shell.dispose(); features.dispose(); registry.dispose(); app.dispose() })
  const flow = app.accountFlow!
  flow.store.setState({ view: 'onboarding' })
  expect(app.foundation.keybindings.run('toggleSettings')).toBe(false)
  expect(app.foundation.keybindings.run('openSearch')).toBe(false)
  shell.closeTab()
  expect(closeWindow).toHaveBeenCalledOnce()
  flow.store.setState({ view: 'app' })
  expect(app.foundation.keybindings.run('toggleSettings')).toBe(true)
})

it.each([
  ['停在原处', () => {}, { page: { kind: 'chat' }, moved: true }],
  ['去了能力中心', f => { f.shell.openCapabilities() }, { page: { kind: 'capabilities' }, moved: false }],
  ['打开了设置', f => { f.shell.openSettings('general') }, { page: { kind: 'chat' }, moved: false }],
] satisfies [string, (f: Awaited<ReturnType<typeof fixture>>) => void, { page: object; moved: boolean }][])('选目录期间%s：完成后不把离开的人拉回新对话', async (_name, go, expected) => {
  const chosen = deferred<string | undefined>()
  const project = { id: 'p', name: '项目', folderPath: '/picked', createdAt: 1, updatedAt: 1 }
  const sidebar = { project: { create: vi.fn(async () => project) }, chooseDirectory: () => chosen.promise, homeDirectory: async () => '/tmp', schedules: { catalog: async () => [], onChanged: () => () => {} }, git: {} } as unknown as SidebarServices
  const f = await fixture({ sidebar })
  const picking = f.shell.sidebar.chooseFolder()
  go(f)
  chosen.resolve('/picked')
  await picking
  expect(f.app.workspace.store.getState().projects.map(item => item.id)).toContain('p')
  expect(f.shell.store.getState().page).toEqual(expected.page)
  expect(f.app.workspace.store.getState().currentSessionId !== 'a').toBe(expected.moved)
})

it('从设置跳到去过的页面：后退先回到设置，底下仍是原来那页', async () => {
  const f = await fixture()
  f.shell.openView('hosted')
  f.shell.openCapabilities()
  f.shell.openSettings('general')
  f.shell.openView('hosted')
  f.shell.history.back()
  expect(f.shell.store.getState()).toMatchObject({ page: { kind: 'capabilities' }, settings: { page: 'general' } })
  f.shell.closeSettings()
  expect(f.shell.store.getState()).toEqual({ mode: 'work', page: { kind: 'capabilities' }, settings: null })
  f.shell.history.back()
  expect(f.shell.store.getState().page).toEqual({ kind: 'feature', id: 'hosted' })
})

it('关掉设置回到打开前那一条：后退不再进设置，前进可以', async () => {
  const f = await fixture()
  f.shell.openAutomations()
  f.shell.openSettings('general')
  f.shell.openSettings('keybindings')
  f.shell.closeSettings()
  f.shell.history.forward()
  expect(f.shell.store.getState()).toMatchObject({ page: { kind: 'automations' }, settings: { page: 'general' } })
  f.shell.closeSettings()
  f.shell.history.back()
  expect(f.shell.store.getState()).toEqual({ mode: 'work', page: { kind: 'chat' }, settings: null })
})

it.each([
  ['打开会话', f => { f.app.chatNavigation.openSession('b') }],
  ['新对话', f => { f.app.chatNavigation.newChat() }],
  ['定位到定时任务', f => { f.app.automations!.reveal({ mode: 'create' }) }],
] satisfies [string, (f: Awaited<ReturnType<typeof fixture>>) => void][])('%s要先改页内再换页，也只算一次跳转、只记一条历史', async (_name, go) => {
  const f = await fixture()
  f.shell.openCapabilities()
  f.shell.openSettings('general')
  const before = f.shell.history.store.getState().entries
  const seen = watch(f, () => go(f))
  expect(seen.places).toHaveLength(1)
  expect(f.shell.history.store.getState().entries.slice(0, -1)).toEqual(before)
})

it('归档提示里的「已归档对话」打开对应的设置页，盖在原来那页上', async () => {
  const f = await fixture()
  f.shell.openCapabilities()
  await f.app.sessionOperations.archive('b')
  f.app.foundation.notices.store.getState().notice!.actions![1]!.onClick()
  expect(f.shell.store.getState()).toMatchObject({ page: { kind: 'capabilities' }, settings: { page: 'archivedProjects' } })
})

it('设置盖着时底下的会话被归档：关掉设置后不再退回那条会话', async () => {
  const f = await fixture()
  f.app.chatNavigation.openSession('b')
  f.shell.openSettings('general')
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { cwd: '/repo' }), hostSession('b', { cwd: '/other', archived: true })], sideChats: [] })
  f.shell.closeSettings()
  const now = f.app.workspace.store.getState().currentSessionId
  expect(now).not.toBe('b')
  const { entries, index } = f.shell.history.store.getState()
  expect(entries[index]).toEqual({ kind: 'chat', sessionId: now })
  expect(entries).not.toContainEqual({ kind: 'chat', sessionId: 'b' })
})
