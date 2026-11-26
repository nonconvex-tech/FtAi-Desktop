// @vitest-environment jsdom
import { act, createElement as h, Fragment, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { AppShell } from '@/components/react/AppShell'
import { WindowControls, WindowMenuBar } from '@/components/react/layout/WindowTitlebar'
import { SettingsPage } from '@/components/react/settings/SettingsPage'
import { InternalUserMark } from '@/components/react/settings/AccountSettings'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/platform-info', () => ({ isMac: true, isWindows: false }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren() })
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const observers = new Set<object>()
  vi.stubGlobal('ResizeObserver', class { observe() { observers.add(this) } unobserve() {} disconnect() { observers.delete(this) } })
  vi.stubGlobal('CSS', {})
  const f = applicationFixture(), application = createApplication(f.services); await application.ready
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { title: 'frame session' })], sideChats: [] })
  application.workspace.selectSession('a')
  application.workspace.updateMessages('a', () => [{ id: 'answer', sessionId: 'a', role: 'assistant', content: 'kept', createdAt: 1, status: 'done' }])
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, application)
  const preferences = { read: () => ({ width: '420', open: true }), writeWidth: vi.fn(), writeOpen: vi.fn() }
  const shell = createShell(application, features, async () => {}, { layoutPreferences: preferences })
  const element = document.createElement('div'); document.body.append(element); const root = createRoot(element)
  const providers = (child: ReturnType<typeof h>) => h(StrictMode, null, h(ApplicationProvider, { application }, h(CoreMessagesProvider, { messages: application.foundation.messages }, h(TooltipProvider, null, child))))
  const render = (child = h(AppShell, { application, features, shell })) => act(async () => root.render(providers(child)))
  await render()
  cleanups.push(async () => { await act(async () => root.unmount()); shell.dispose(); features.dispose(); registry.dispose(); application.dispose(); element.remove(); expect(observers.size).toBe(0) })
  return { ...f, application, features, registry, shell, element, render, preferences }
}

it('内部设置的入口、标题和实际插槽随身份更新，撤权后的页面不留正文', async () => {
  const f = await fixture(), t = f.application.foundation.messages.t
  const Settings = () => h(SettingsPage, { title: 'Private settings', titleSuffix: h(InternalUserMark) }, h('p', null, 'private proof'))
  await act(async () => f.registry.register({ id: 'private-settings', name: () => '', description: () => '',
    settings: { label: () => 'Private settings', component: Settings, icon: () => null, group: 'integrations', order: 1, internal: true },
  }))
  await act(async () => f.shell.openSettings())
  const nav = () => [...f.element.querySelectorAll<HTMLButtonElement>('.react-shell-settings [data-sidebar="menu-button"]')].find(button => button.textContent === 'Private settings')
  // 没有内部身份时直达入口也打不开。
  await act(async () => f.shell.openSettings('private-settings'))
  expect(f.element.querySelector('.settings-content')?.textContent).not.toContain('private proof')
  await act(async () => f.application.identity.setState({ account: { ...f.application.identity.getState().account!, internal: true } }))
  await act(async () => f.shell.openSettings('private-settings'))
  expect(f.element.querySelector('.settings-content')?.textContent).toContain('private proof')
  expect(f.element.querySelector('.page-heading-title-row [role=img]')?.getAttribute('aria-label')).toBe(t('internalUser.markLabel'))
  expect(nav()).toBeUndefined()
  await act(async () => f.application.identity.setState({ account: null }))
  expect(f.element.querySelector('.settings-content')?.textContent).not.toContain('private proof')
  expect(f.shell.store.getState().settingsId).toBe('general')
})

it('「更多」只列能打开的功能页：按 order 排序，内部功能随身份出现，点击打开视图并高亮，从功能页进设置再返回回到它', async () => {
  const f = await fixture()
  const entry = (label: string, order: number) => ({ label: () => label, icon: () => null, order })
  const View = (text: string) => () => h('p', null, text)
  const moreButton = () => f.element.querySelector<HTMLButtonElement>(`.app-shell-navigation-rail [aria-label="${f.application.foundation.messages.t('sidebar.moreFeatures')}"]`)
  // 没有功能页时没有按钮；占了导航栏或自己说不列出的不算。
  await act(async () => {
    f.registry.register({ id: 'on-rail', name: () => '', description: () => '', view: { component: View('rail'), toolbar: { title: () => 'rail' }, rail: { ...entry('Rail', 50), activeIcon: () => null }, more: entry('Rail', 1) } })
    f.registry.register({ id: 'unlisted', name: () => '', description: () => '', listed: () => false, view: { component: View('unlisted'), toolbar: { title: () => 'unlisted' }, more: entry('Unlisted', 1) } })
    f.registry.register({ id: 'private-page', name: () => '', description: () => '', view: { component: View('private'), toolbar: { title: () => 'Private' }, internal: true, more: entry('Private', 20) } })
  })
  expect(moreButton()).toBeNull()

  let remove = () => {}
  await act(async () => {
    remove = f.registry.register({ id: 'team-page', name: () => '', description: () => '', view: { component: View('team proof'), toolbar: { title: () => 'Team' }, more: entry('Team', 30) }, settings: { label: () => 'Team settings', component: () => h(SettingsPage, { title: 'Team settings' }), icon: () => null, group: 'integrations', order: 1 } })
  })
  await act(async () => f.application.identity.setState({ account: { ...f.application.identity.getState().account!, internal: true } }))
  const open = () => act(async () => moreButton()!.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })))
  await open()
  const items = () => [...document.querySelectorAll<HTMLElement>('[role=menuitem]')]
  // 每行是并列的两个菜单项：打开功能页，以及只有图标的「固定到侧边栏」（按 aria-label 认）。
  expect(items().map(item => item.textContent || item.getAttribute('aria-label'))).toEqual(['Private', 'Pin Private to sidebar', 'Team', 'Pin Team to sidebar'])
  await act(async () => items().find(item => item.textContent === 'Team')!.click())
  expect(f.features.store.getState().view).toBe('feature:team-page')
  expect(f.element.textContent).toContain('team proof')
  expect(moreButton()?.getAttribute('aria-current')).toBe('page')

  // 设置盖在功能页上面：更多不再高亮，返回键回到功能页而不是「功能与插件」。
  await act(async () => f.shell.openSettings('team-page'))
  expect(f.shell.store.getState().settingsOpen).toBe(true)
  expect(moreButton()?.getAttribute('aria-current')).toBeNull()
  await act(async () => f.element.querySelector<HTMLButtonElement>(`.settings-content [aria-label="${f.application.foundation.messages.t('common.back')}"]`)!.click())
  expect(f.shell.store.getState().settingsOpen).toBe(false)
  expect(f.features.store.getState().view).toBe('feature:team-page')

  // 撤销后回到聊天；剩下的内部功能页随身份一起消失，按钮不留。
  await act(async () => remove())
  expect(f.features.store.getState().view).toBeNull()
  await act(async () => f.application.identity.setState({ account: { ...f.application.identity.getState().account!, internal: false } }))
  expect(moreButton()).toBeNull()
})

it('真实外壳的 composer 接通两次 Esc，设置隐藏聊天时不会停止后台运行', async () => {
  const f = await fixture(), app = f.application, stop = vi.spyOn(app.sending, 'stop').mockReturnValue(true)
  await act(async () => { await app.chat.ensureHistory('a'); app.chat.store.setState(state => ({ sessions: new Map(state.sessions).set('a', { ...state.sessions.get('a')!, running: true }) })) })
  const escape = () => act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  await escape(); expect(f.element.querySelector('[data-escape-stop-hint]')?.textContent).toBe(app.foundation.messages.t('chat.view.escToStop')); expect(stop).not.toHaveBeenCalled()
  // 离场过渡：提示先转入 closed 播完退场动画，再卸载。
  await act(async () => f.shell.openSettings()); expect(f.element.querySelector('[data-escape-stop-hint]')?.getAttribute('data-state')).toBe('closed')
  // jsdom 未实现 AnimationEvent 时 React 监听 WebKit 事件名，两种都派发以覆盖同一结束语义。
  await act(async () => { const hint = f.element.querySelector('[data-escape-stop-hint]')!; hint.dispatchEvent(new Event('animationend', { bubbles: true })); hint.dispatchEvent(new Event('webkitAnimationEnd', { bubbles: true })) }); expect(f.element.querySelector('[data-escape-stop-hint]')).toBeNull()
  await escape(); await escape(); expect(stop).not.toHaveBeenCalled()
  await act(async () => f.shell.closeSettings()); await escape(); expect(stop).not.toHaveBeenCalled(); await escape(); expect(stop).toHaveBeenCalledWith('a')
})

it('标题由外壳唯一承载，调宽与折叠共用状态；隐藏侧栏和设置返回不重建聊天正文与草稿', async () => {
  const f = await fixture(), t = f.application.foundation.messages.t
  const root = f.element.querySelector<HTMLElement>('[data-ftai-renderer]')!
  expect(root.getAttribute('data-sidebar')).toBe('window-shell')
  expect(root.style.getPropertyValue('--sidebar-width')).toBe('368px')
  expect(f.element.querySelectorAll('.app-shell-workspace-titlebar .page-toolbar')).toHaveLength(1)
  expect(f.element.querySelector('[data-chat-main] h1')).toBeNull()
  const body = f.element.querySelector('[data-chat-main]')
  const resize = f.element.querySelector<HTMLElement>('[role="separator"]')!
  await act(async () => resize.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  expect(f.preferences.writeWidth).toHaveBeenLastCalledWith(425)
  await act(async () => f.application.composer.setText('a', 'frame draft'))
  await act(async () => f.element.querySelector<HTMLButtonElement>(`button[aria-label="${t('sidebar.collapse')}"]`)!.click())
  expect(f.element.querySelector('.react-shell-context-content')?.hasAttribute('inert')).toBe(true)
  expect(f.element.querySelector(`[aria-label="${t('sidebar.newChat')}"]`)).not.toBeNull()
  await act(async () => f.shell.openSettings())
  expect(f.element.querySelector('.react-shell-workspace')?.hasAttribute('inert')).toBe(true)
  await act(async () => f.shell.closeSettings())
  expect(f.element.querySelector('[data-chat-main]')).toBe(body)
  expect(f.application.workspace.drafts.get('a').draft).toBe('frame draft')
  expect(f.preferences.writeOpen.mock.calls).toEqual([[false]])
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
})

it('无上下文侧栏的插件视图不改偏好，设置只隐藏该视图；撤销返回聊天且旧视图不能复活', async () => {
  const f = await fixture()
  const Frame = () => h('iframe', { 'data-frame-proof': true, title: 'proof' })
  const Icon = () => null
  let remove!: () => void
  await act(async () => { remove = f.registry.register({ id: 'frame-proof', name: () => '', description: () => '', view: { component: Frame, rail: { label: () => 'proof', icon: Icon, activeIcon: Icon, order: 1 }, toolbar: { title: () => 'proof title' } } }); f.shell.openView('frame-proof') })
  const frame = f.element.querySelector('[data-frame-proof]')
  expect(frame).not.toBeNull()
  expect(f.element.querySelector('.react-shell-context')?.getAttribute('data-available')).toBe('false')
  expect(f.element.querySelector('[data-sidebar="shell"]')?.getAttribute('aria-hidden')).toBe('true')
  for (let i = 0; i < 10; i++) {
    await act(async () => f.shell.openSettings())
    await act(async () => f.shell.closeSettings())
    expect(f.element.querySelector('[data-frame-proof]')).toBe(frame)
  }
  expect(f.preferences.writeWidth).not.toHaveBeenCalled(); expect(f.preferences.writeOpen).not.toHaveBeenCalled()
  await act(async () => remove())
  expect(f.element.querySelector('[data-frame-proof]')).toBeNull()
  expect(f.element.querySelector('[data-chat-main]')).not.toBeNull()
  expect(f.shell.layout.width()).toBe(368)
})

it('非 macOS 自绘窗口控制和菜单调用既有操作；最大化状态更新不重建业务应用', async () => {
  const f = await fixture(), t = f.application.foundation.messages.t
  const minimize = vi.spyOn(f.shell.windowChrome, 'minimize'), maximize = vi.spyOn(f.shell.windowChrome, 'toggleMaximize'), close = vi.spyOn(f.shell.windowChrome, 'close')
  await f.render(h(Fragment, null, h(WindowMenuBar, { application: f.application, shell: f.shell, features: f.features }, h('span', null, 'navigation')), h(WindowControls, { shell: f.shell })))
  await act(async () => f.element.querySelector<HTMLButtonElement>(`[aria-label="${t('windowControls.minimize')}"]`)!.click())
  await act(async () => f.element.querySelector<HTMLButtonElement>(`[aria-label="${t('windowControls.maximize')}"]`)!.click())
  await act(async () => f.shell.windowChrome.store.setState({ maximized: true }))
  expect(f.element.querySelector(`[aria-label="${t('windowControls.restore')}"]`)).not.toBeNull()
  await act(async () => f.element.querySelector<HTMLButtonElement>(`[aria-label="${t('windowControls.close')}"]`)!.click())
  expect(minimize).toHaveBeenCalledOnce(); expect(maximize).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce()
  expect(f.application.store.getState().phase).toBe('ready')
})

it('一级入口与功能入口统一按 order 排序；设置齿轮常驻，再点只展开分类，返回行关闭设置', async () => {
  const f = await fixture(), t = f.application.foundation.messages.t
  const Icon = () => null
  await act(async () => { f.registry.register({ id: 'early-view', name: () => '', description: () => '', view: { component: () => null, rail: { label: () => 'early', icon: Icon, activeIcon: Icon, order: 5 }, toolbar: { title: () => 'early' } } }) })
  expect([...f.element.querySelectorAll('.app-shell-rail-destinations button')].map(button => button.getAttribute('aria-label'))).toEqual(['early', t('sidebar.home')])
  const gear = () => f.element.querySelector<HTMLButtonElement>(`.app-shell-rail-footer button[aria-label="${t('sidebar.account.settings')}"]`)!
  await act(async () => gear().click())
  expect(f.shell.store.getState().settingsOpen).toBe(true)
  await act(async () => f.shell.layout.setOpen(false))
  await act(async () => gear().click())
  expect(f.shell.store.getState().settingsOpen).toBe(true)
  expect(f.shell.layout.store.getState().open).toBe(true)
  const back = [...f.element.querySelectorAll<HTMLButtonElement>('.react-shell-settings [data-sidebar="menu-button"]')].find(button => button.textContent === t('settings.back'))!
  await act(async () => back.click())
  expect(f.shell.store.getState().settingsOpen).toBe(false)
})

it('运行失败页没有主界面的顶栏，整页都能拖窗，说明文字退出拖窗才能选中', async () => {
  const f = await fixture()
  await act(async () => f.application.fail(new Error('boom')))
  const page = f.element.querySelector('[data-runtime-phase="failed"]')!
  expect(page.classList).toContain('window-drag-region')
  expect(page.querySelector('[role=alert]')!.classList).toContain('window-no-drag')
})
it('提示离场时保留 150ms 动画再卸载', async () => {
  const f = await fixture(), notices = f.application.foundation.notices
  const toast = () => document.body.querySelector('[role="status"][aria-live="polite"]')
  vi.useFakeTimers()
  try {
    await act(async () => notices.showNotice('success', 'saved'))
    expect(toast()?.textContent).toBe('saved')
    await act(async () => notices.dismissNotice())
    expect(toast()?.textContent).toBe('saved')
    await act(async () => { vi.advanceTimersByTime(150) })
    expect(toast()).toBeNull()
  } finally { vi.useRealTimers() }
})
