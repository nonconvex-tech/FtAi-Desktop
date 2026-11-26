import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { createFeatureActions } from '@/stores/react/feature-actions'
import { createMessages } from '@/i18n/react'
import { browserSettingsFixture } from './helpers/react-browser-settings'
import { applicationFixture } from './helpers/react-application'
import { foundationBrowser } from './helpers/foundation-browser'
import { capabilitiesFixture } from './helpers/react-capabilities'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })
const Component = () => null
function fixture() {
  foundationBrowser()
  const io = applicationFixture(), application = createApplication(io.services)
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, application)
  features.start()
  const shell = createShell(application, features)
  return { ...io, application, registry, features, shell }
}

it('只有设置的内部功能统一拦截直达、SDK 与历史恢复，撤权清详情且不自动复活', async () => {
  const f = fixture()
  await f.application.ready
  const remove = f.registry.register({ id: 'restricted', name: () => '', description: () => '',
    settings: { component: Component, label: () => '', icon: Component, group: 'integrations', order: 1, internal: true },
  })
  const registration = f.registry.store.getState().registrations[0]!
  const actions = createFeatureActions(f.application, f.shell, registration, {}, () => true)
  expect(f.features.openSettings('restricted')).toBe(false)
  expect(actions.openSettings()).toBe(false)
  expect(f.shell.store.getState().settingsOpen).toBe(false)
  f.application.identity.setState({ account: { ...f.application.identity.getState().account!, internal: true } })
  f.shell.openSettings('general'); f.shell.history.flush()
  expect(actions.openSettings()).toBe(true); f.shell.history.flush()
  f.shell.setSettingsDetail('old-detail')
  f.application.identity.setState({ account: { ...f.application.identity.getState().account!, internal: false } })
  expect(f.features.store.getState().settings).toBeNull()
  expect(f.shell.store.getState()).toMatchObject({ settingsOpen: true, settingsId: 'general', settingsDetail: null })
  f.shell.history.flush()
  for (const navigate of [f.shell.history.back, f.shell.history.forward]) {
    navigate()
    expect(f.features.store.getState().settings).toBeNull()
  }
  expect(actions.openSettings()).toBe(false)
  f.application.identity.setState({ account: { ...f.application.identity.getState().account!, internal: true } })
  expect(f.features.store.getState().settings).toBeNull()
  expect(actions.openSettings()).toBe(true)
  remove(); expect(actions.openSettings()).toBe(false)
  f.shell.dispose(); f.features.dispose(); f.registry.dispose(); f.application.dispose()
})

it('原生菜单与键位打开同一设置状态；聊天新建只在 ready 后开放且不提前创建宿主会话', async () => {
  const f = fixture()
  expect(f.application.foundation.keybindings.run('newChat')).toBe(false)
  await f.application.ready
  expect(f.application.foundation.keybindings.run('newChat')).toBe(true)
  expect(f.application.workspace.getSession(f.application.workspace.store.getState().currentSessionId)?.pending).toBe(true)
  expect(f.services.session.create).not.toHaveBeenCalled()
  expect(f.application.browserTools.store.getState().executorReady).toBe(false)
  f.events.settings.emit()
  expect(f.shell.store.getState().settingsOpen).toBe(true)
  f.application.foundation.keybindings.run('toggleSettings')
  expect(f.shell.store.getState().settingsOpen).toBe(false)
  f.shell.openSettings(); f.shell.openHome()
  expect(f.shell.store.getState().settingsOpen).toBe(false)
  f.shell.dispose(); f.features.dispose(); f.registry.dispose(); f.application.dispose()
  expect(Object.values(f.events).every(event => event.handlers.size === 0)).toBe(true)
})

it('插件设置撤销回到常规，工作区选择保持；权限丢失后回首页，旧导航不能复活', async () => {
  const f = fixture()
  await f.application.ready
  const remove = f.registry.register({ id: 'sample', name: () => '', description: () => '',
    view: { component: Component, rail: { label: () => '', icon: Component, activeIcon: Component, order: 1 }, toolbar: { title: () => '' }, internal: true },
    settings: { component: Component, label: () => '', icon: Component, group: 'personal', order: 11 },
  })
  f.shell.openView('sample')
  expect(f.features.store.getState().view).toBeNull()
  f.application.identity.setState({ account: { ...f.application.identity.getState().account!, internal: true } })
  f.shell.openView('sample'); f.shell.openSettings('sample')
  expect(f.features.store.getState()).toMatchObject({ view: 'feature:sample', settings: 'feature:sample' })
  f.shell.closeSettings()
  expect(f.features.store.getState().view).toBe('feature:sample')
  f.application.identity.setState({ account: { ...f.application.identity.getState().account!, internal: false } })
  expect(f.features.store.getState().view).toBeNull()
  f.shell.openSettings('sample'); remove()
  expect(f.shell.store.getState().settingsOpen).toBe(true)
  expect(f.features.store.getState().settings).toBeNull()
  f.shell.openHome(); f.shell.openSettings('sample')
  expect(f.shell.store.getState().settingsOpen).toBe(false)
  f.application.fail(new Error('offline'))
  f.shell.openSettings(); f.shell.openView('sample')
  expect(f.shell.store.getState().settingsOpen).toBe(false)
  expect(f.application.foundation.keybindings.run('toggleSettings')).toBe(false)
  f.shell.dispose(); f.features.dispose(); f.registry.dispose(); f.application.dispose()
})

it('提示按双语消息语序保留 React 操作节点，无 HTML 拼装或字符串化丢失', () => {
  const messages = createMessages('zh-CN')
  const first = createElement('button', { type: 'button' }, 'Open'), second = createElement('button', { type: 'button' }, 'Settings')
  for (const locale of ['zh-CN', 'en-US'] as const) {
    messages.apply(locale)
    const parts = messages.renderParts('settings.archivedProjects.restoreToast.message', { action1: first })
    // 真实已存在的消息用于验证节点插值；两动作模板另行核对各节点身份。
    expect(parts).toContain(first)
    const pair = messages.renderParts('sidebar.archiveToast.message', { action1: first, action2: second })
    expect(pair.filter(part => part === first || part === second)).toEqual([first, second])
  }
  messages.dispose()
})

it('浏览器核心设置和从属详情进入同一历史；重选父页回列表，扩展不再占单独的设置位置', async () => {
  foundationBrowser(); const f = browserSettingsFixture(), app = createApplication(f.services); await app.ready
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, app), shell = createShell(app, features)
  shell.openSettings('browserData'); shell.setSettingsDetail('history'); await Promise.resolve(); expect(shell.store.getState()).toMatchObject({ settingsOpen: true, settingsId: 'browserData', settingsDetail: 'history' })
  shell.openSettings('browserData'); expect(shell.store.getState().settingsDetail).toBeNull()
  shell.openSettings('browserExtension'); expect(shell.store.getState().settingsId).toBe('browserData')
  // 这个应用实例没有账户页：不指定页面时退回常规。
  shell.openSettings(); expect(shell.store.getState().settingsId).toBe('general')
  shell.dispose(); features.dispose(); registry.dispose(); app.dispose()
})

it('归档提示里点「设置」打开已归档对话设置页', async () => {
  const f = fixture()
  await f.application.ready
  f.application.sessionOperations.store.setState(state => ({ revealArchivedRevision: state.revealArchivedRevision + 1 }))
  expect(f.shell.store.getState()).toMatchObject({ settingsOpen: true, settingsId: 'archivedProjects' })
})

// 标签页式的视图经 view.history 报当前标签：后退先在标签之间退再退出视图，关掉的标签跳过且不重新打开。
it('声明 history 的视图把内部位置记进历史，失效的位置跳过', async () => {
  const f = fixture()
  await f.application.ready
  let tabs = ['home'], active = 'home'
  const restore = vi.fn((key: string) => { active = key })
  f.registry.register({ id: 'tabbed', name: () => '', description: () => '',
    view: { component: Component, rail: { label: () => '', icon: Component, activeIcon: Component, order: 1 }, toolbar: { title: () => '' },
      history: { current: () => active, restore, isRestorable: (key) => tabs.includes(key) } },
  })
  const open = (key: string) => {
    if (!tabs.includes(key)) tabs.push(key)
    active = key; f.registry.invalidate(); f.shell.history.flush()
  }
  f.shell.history.flush()
  f.shell.openView('tabbed'); f.shell.history.flush()
  open('a'); open('b')

  f.shell.history.back(); expect(active).toBe('a')
  f.shell.history.back(); expect(active).toBe('home')
  f.shell.history.back(); expect(f.features.store.getState().view).toBeNull()

  f.shell.history.forward()
  expect(f.features.store.getState().view).toBe('feature:tabbed')
  expect(active).toBe('home')
  f.shell.history.forward(); f.shell.history.forward(); expect(active).toBe('b')

  tabs = ['home', 'b']; restore.mockClear()
  f.shell.history.back()
  expect(active).toBe('home')
  expect(restore.mock.calls).toEqual([['home']])
  f.shell.dispose(); f.features.dispose(); f.registry.dispose(); f.application.dispose()
})

it('feature.enter 按主列落定的功能区报：一次导航只报一次，同区内切换、设置页与重复进入不报，后退同一口径', async () => {
  foundationBrowser()
  const io = capabilitiesFixture(), application = createApplication(io.services)
  await application.ready
  const registry = createFeatureRegistry(), features = createFeatureHost(registry, application)
  features.start()
  const entered: string[] = []
  const shell = createShell(application, features, undefined, {
    tracking: { trackFeatureEnter: key => entered.push(key), trackFeatureViewEnter: id => entered.push(`feature:${id}`) },
  })
  registry.register({ id: 'demo', name: () => '', description: () => '',
    view: { component: Component, rail: { label: () => '', icon: Component, activeIcon: Component, order: 1 }, toolbar: { title: () => '' } },
  })
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); shell.history.flush() }
  await settle()

  shell.openCapabilities(); await settle()
  application.capabilities!.navigate({ tab: 'skills' }); await settle()
  application.capabilities!.navigate({ tab: 'skills', id: '/proof/SKILL.md' }); await settle()
  shell.openView('demo'); await settle()
  // 从功能视图去能力中心：先关视图、再切核心视图，中间的对话页不算进入
  shell.openCapabilities({ tab: 'mcp' }); await settle()
  shell.openSettings(); await settle()
  shell.closeSettings(); await settle()
  shell.openHome(); await settle()
  shell.openHome(); await settle()
  shell.history.back(); await settle()
  expect(entered).toEqual(['plugins', 'skill_hub', 'feature:demo', 'mcp', 'ai_chat', 'mcp'])
  shell.dispose(); features.dispose(); registry.dispose(); application.dispose()
})
