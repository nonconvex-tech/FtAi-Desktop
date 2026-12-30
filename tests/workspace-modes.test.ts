// @vitest-environment jsdom
import { act, createElement as h, useState, type ComponentType } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { FeatureDefinition, FeatureMode, FeatureRailEntry } from '@ftai/plugin-sdk/features'
import { AppShell } from '@/components/react/AppShell'
import { NAVIGATION_SIDEBAR_MIN_WIDTH, navigationSidebarMinWidthFor } from '@/lib/app-layout'
import { createShellLayout } from '@/stores/react/shell-layout'
import type { LayoutPreferencesService } from '@/services/layout-preferences.service'
import { hostSession } from './helpers/react-application'
import { capabilitiesFixture } from './helpers/react-capabilities'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanups.splice(0)) await dispose(); vi.unstubAllGlobals() })

const Icon = () => null
const label = () => 'Sample'

/** 有自己状态的一块：重新挂载计数就回到 0，用来看它离开后是不是还挂着。 */
const counter = (name: string): ComponentType => () => {
  const [count, setCount] = useState(0)
  return h('button', { 'data-counter': name, onClick: () => { setCount(count + 1) } }, count)
}

function research(mode: Partial<FeatureMode> = {}): FeatureDefinition {
  return {
    id: 'sample', name: label, description: label,
    mode: {
      id: 'research', label, icon: Icon, order: 10,
      view: { component: counter('page'), toolbar: { title: label } },
      sidebar: counter('list'), newChat: vi.fn(), openSearch: vi.fn(), ...mode,
    },
  }
}
const page = (id: string, modes?: FeatureRailEntry['modes']): FeatureDefinition => ({
  id, name: label, description: label,
  view: { component: () => null, toolbar: { title: label }, rail: { label, icon: Icon, activeIcon: Icon, order: 50, ...(modes && { modes }) } },
})

/** 一个应用实例，有两条本机会话；`render` 时画出整个外壳。 */
async function fixture(preferences?: Partial<LayoutPreferencesService>) {
  const f = await renderFixture(undefined, preferences ? { layoutPreferences: { read: () => ({ width: null, open: true }), writeWidth() {}, writeOpen() {}, ...preferences } } : {})
  cleanups.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  const press = (id: Parameters<typeof f.app.foundation.keybindings.run>[0]) => f.app.foundation.keybindings.run(id)
  return {
    ...f, press,
    place: () => { const { mode, page } = f.shell.store.getState(); return [mode, 'id' in page ? `${page.kind}:${page.id}` : page.kind] },
    async draw() { await f.render(h(AppShell, { application: f.app, features: f.features, shell: f.shell })); await settleRender() },
    async run(action: () => unknown) { await act(async () => { action() }); await settleRender() },
    switcher: () => f.el.querySelectorAll('[data-segmented-value]'),
    counter: (name: string) => f.el.querySelector<HTMLElement>(`[data-counter="${name}"]`),
    entry: (id: string) => f.el.querySelector(`[data-feature-tip="rail:feature:${id}"]`),
  }
}

it('只有「工作」一个模式时没有切换器、没有切换快捷键，它们的键位也不占着', async () => {
  const f = await fixture(), { keybindings } = f.app.foundation
  await f.draw()
  expect(f.switcher()).toHaveLength(0)
  expect(f.press('nextMode')).toBe(false)
  expect(keybindings.findConflict('mod+alt+arrowright', 'newChat')).toBeNull()

  let remove = () => {}
  await f.run(() => { remove = f.registry.register(research()) })
  expect([...f.switcher()].map(node => node.getAttribute('data-segmented-value'))).toEqual(['research', 'work'])
  expect(keybindings.findConflict('mod+alt+arrowright', 'newChat')).toBe('nextMode')

  await f.run(remove)
  expect(f.switcher()).toHaveLength(0)
  expect(keybindings.findConflict('mod+alt+arrowright', 'newChat')).toBeNull()
})

it('快捷键在相邻模式之间切换，到头不动；设置开着时先关掉', async () => {
  const f = await fixture()
  f.registry.register(research())
  expect(f.press('nextMode')).toBe(true)
  expect(f.place()).toEqual(['work', 'chat'])
  f.press('previousMode')
  expect(f.place()).toEqual(['research', 'mode:research'])
  f.press('previousMode')
  expect(f.place()).toEqual(['research', 'mode:research'])
  f.shell.openSettings()
  f.press('nextMode')
  expect(f.place()).toEqual(['work', 'chat'])
  expect(f.shell.store.getState().settings).toBeNull()
})

it('共用的页面不换模式，两边各记住停在哪一页；打开本机会话回到「工作」', async () => {
  const f = await fixture()
  f.registry.register(research()); f.registry.register(page('board')); f.registry.register(page('tasks'))
  f.shell.openView('tasks')
  f.shell.switchMode('research')
  f.shell.openView('board')
  expect(f.place()).toEqual(['research', 'feature:board'])
  f.shell.switchMode('work')
  expect(f.place()).toEqual(['work', 'feature:tasks'])
  f.shell.switchMode('research')
  expect(f.place()).toEqual(['research', 'feature:board'])
  // 直达模式去的是它的主页面，不是上次停的那一页
  f.shell.openMode('research')
  expect(f.place()).toEqual(['research', 'mode:research'])
  f.app.chatNavigation.openSession('b')
  expect(f.place()).toEqual(['work', 'chat'])
})

it('限定了模式的页面只在那个模式里有入口，从别处打开时切过去', async () => {
  const f = await fixture()
  f.registry.register(research()); f.registry.register(page('board')); f.registry.register(page('desk', ['work']))
  await f.draw()
  expect([f.entry('board'), f.entry('desk')].every(Boolean)).toBe(true)
  await f.run(() => f.shell.switchMode('research'))
  expect([!!f.entry('board'), !!f.entry('desk')]).toEqual([true, false])
  await f.run(() => f.shell.openView('desk'))
  expect(f.place()).toEqual(['work', 'feature:desk'])
})

it('进过的模式切走后仍挂着，页面与侧栏列表的状态都在，会话列表同样保活', async () => {
  const f = await fixture()
  f.registry.register(research())
  await f.draw()
  expect(f.counter('page')).toBeNull()
  await f.run(() => f.shell.switchMode('research'))
  await f.run(() => { f.counter('page')!.click(); f.counter('list')!.click() })
  const session = f.el.querySelector('[data-session-row="a"]')
  expect(session?.closest('[inert]')).toBeTruthy()

  await f.run(() => f.shell.switchMode('work'))
  expect(['page', 'list'].map(name => [f.counter(name)?.textContent, !!f.counter(name)?.closest('[inert]')])).toEqual([['1', true], ['1', true]])
  expect(f.el.querySelector('[data-session-row="a"]')).toBe(session)
  expect(session?.closest('[inert]')).toBeNull()

  await f.run(() => f.shell.switchMode('research'))
  expect(f.counter('page')?.closest('[inert]')).toBeNull()
})

it('模式撤掉时回到「工作」里离开的那一页，历史里它的位置跳过', async () => {
  const f = await fixture(), remove = f.registry.register(research())
  f.registry.register(page('tasks')); f.shell.openView('tasks')
  f.shell.switchMode('research')
  remove()
  expect(f.place()).toEqual(['work', 'feature:tasks'])
  expect(f.shell.switchMode('research')).toBe(false)
  expect(f.shell.history.previous()).not.toMatchObject({ kind: 'mode' })
})

it('停在共用页面时模式撤掉，页面留着；只限在那个模式里的页面不留', async () => {
  const f = await fixture()
  f.registry.register(page('board')); f.registry.register(page('lab', ['research']))
  let remove = f.registry.register(research())
  f.shell.switchMode('research'); f.shell.openView('board')
  remove()
  expect(f.place()).toEqual(['work', 'feature:board'])
  remove = f.registry.register(research())
  f.shell.openView('lab')
  expect(f.place()).toEqual(['research', 'feature:lab'])
  remove()
  expect(f.place()).toEqual(['work', 'feature:board'])
})

it('功能开关关掉时它的模式随之消失、回到「工作」，再打开又有；声明关着也画的留着', async () => {
  const base = capabilitiesFixture(), row = { name: '@x/sample', title: { en: 'Sample' }, description: null, enabled: true }
  base.management.listFeaturePlugins.mockImplementation(async () => [row] as never)
  const f = await renderFixture(base as never)
  cleanups.push(f.dispose)
  f.registry.register(research(), row.name)
  f.registry.register({ ...research(), id: 'other', mode: { ...research().mode!, id: 'kept', order: 20, view: { ...research().mode!.view, renderWhenOff: true } } }, row.name)
  f.shell.switchMode('research')
  const flip = async (enabled: boolean) => { row.enabled = enabled; base.switchesChanged(); await settleRender() }
  await flip(false)
  expect(f.features.modeIds()).toEqual(['kept', 'work'])
  expect(f.shell.store.getState().mode).toBe('work')
  // 拨开关是用户的操作
  f.shell.stayInMode()
  await flip(true)
  expect(f.features.modeIds()).toEqual(['research', 'kept', 'work'])
  expect(f.shell.store.getState().mode).toBe('work')
})

it('后退、前进连同模式一起还原', async () => {
  const f = await fixture()
  f.registry.register(research()); f.registry.register(page('tasks'))
  f.app.chatNavigation.openSession('a')
  f.shell.switchMode('research')
  f.shell.openView('tasks')
  f.app.chatNavigation.openSession('b')
  const back = () => { f.shell.history.back(); return f.place() }, forward = () => { f.shell.history.forward(); return f.place() }
  expect([back(), back(), back()]).toEqual([['research', 'feature:tasks'], ['research', 'mode:research'], ['work', 'chat']])
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  expect([forward(), forward()]).toEqual([['research', 'mode:research'], ['research', 'feature:tasks']])
})

it('新对话与搜索交给当前模式，只作用于会话列表的快捷键在别的模式里不动作', async () => {
  const f = await fixture(), newChat = vi.fn(), openSearch = vi.fn()
  f.registry.register(research({ newChat, openSearch })); f.registry.register(page('tasks'))
  f.shell.switchMode('research'); f.shell.openView('tasks'); f.shell.layout.setOpen(false)
  f.press('newChat')
  expect(newChat).toHaveBeenCalledOnce()
  expect(f.place()).toEqual(['research', 'mode:research'])
  f.press('openSearch')
  expect(openSearch).toHaveBeenCalledOnce()
  expect(f.shell.layout.store.getState().open).toBe(true)
  expect(f.shell.sidebar.store.getState().searchOpen).toBe(false)
  expect(f.press('openSession1')).toBe(false)

  f.shell.switchMode('work')
  f.press('newChat'); f.press('openSearch')
  expect([newChat, openSearch].map(spy => spy.mock.calls.length)).toEqual([1, 1])
  expect(f.shell.sidebar.store.getState().searchOpen).toBe(true)
  expect(f.press('openSession1')).toBe(true)
})

it('没有搜索的模式里搜索快捷键不动作', async () => {
  const f = await fixture()
  f.registry.register(research({ openSearch: undefined }))
  f.shell.switchMode('research')
  expect(f.press('openSearch')).toBe(false)
})

it('启动时回到上次的模式，不留后退；用户动过之后才出现的不再切，撤掉也不改记住的选择', async () => {
  const writeMode = vi.fn(), preferences = { readMode: () => 'research', writeMode }
  const f = await fixture(preferences), remove = f.registry.register(research())
  expect(f.place()).toEqual(['research', 'mode:research'])
  expect(f.shell.history.previous()).toBeNull()
  writeMode.mockClear()
  remove()
  expect(f.place()).toEqual(['work', 'chat'])
  expect(writeMode).not.toHaveBeenCalled()

  const late = await fixture(preferences)
  late.shell.stayInMode()
  late.registry.register(research())
  expect(late.place()).toEqual(['work', 'chat'])
})

it('模式撤掉后马上又有了，切回离开时的那一页，开着的设置不关；期间用户动过就留在「工作」', async () => {
  const f = await fixture()
  let remove = f.registry.register(research())
  f.registry.register(page('tasks'))
  f.shell.switchMode('research'); f.shell.openView('tasks'); f.shell.openSettings('general')
  const again = () => { remove(); expect(f.place()[0]).toBe('work'); remove = f.registry.register(research()) }
  again()
  expect(f.place()).toEqual(['research', 'feature:tasks'])
  expect(f.shell.store.getState().settings?.page).toBe('general')
  f.shell.closeSettings()

  remove(); f.shell.stayInMode(); f.registry.register(research())
  expect(f.place()[0]).toBe('work')
})

it('模式 id 不能是 work、不能重名，只跳过模式，功能的其余部分照常', async () => {
  const f = await fixture()
  f.registry.register({ ...page('first'), mode: research({ id: 'work' }).mode })
  f.registry.register(research())
  f.registry.register({ ...page('second'), mode: research().mode })
  expect(f.features.modeIds()).toEqual(['research', 'work'])
  expect(f.features.modeOf('research')?.feature.id).toBe('sample')
  expect(f.shell.openView('second')).toBe(true)
})

it('最窄侧栏：一个模式时不变，有切换器时放得下它；只改显示，不改用户的首选宽度', () => {
  expect([0, 1, 2, 3].map(navigationSidebarMinWidthFor)).toEqual([NAVIGATION_SIDEBAR_MIN_WIDTH, NAVIGATION_SIDEBAR_MIN_WIDTH, 252, 280])
  const writeWidth = vi.fn(), layout = createShellLayout({ read: () => ({ width: '230', open: true }), writeWidth, writeOpen() {} })
  layout.setMinWidth(navigationSidebarMinWidthFor(2))
  expect(layout.width()).toBe(252)
  layout.beginResize(252); layout.resize(200)
  expect(layout.width()).toBe(252)
  layout.finishResize()
  layout.setMinWidth(navigationSidebarMinWidthFor(1))
  layout.beginResize(252); layout.resize(200)
  expect(layout.width()).toBe(NAVIGATION_SIDEBAR_MIN_WIDTH)
  layout.dispose()

  const untouched = createShellLayout({ read: () => ({ width: '230', open: true }), writeWidth, writeOpen() {} })
  untouched.setMinWidth(252); untouched.setMinWidth(NAVIGATION_SIDEBAR_MIN_WIDTH)
  expect(untouched.width()).toBe(230)
  untouched.dispose()
})
