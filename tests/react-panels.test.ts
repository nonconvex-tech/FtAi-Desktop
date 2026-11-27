import { afterEach, expect, it, vi } from 'vitest'
import { panelsFixture, panelFeature } from './helpers/react-panels'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import type { PanelPreferencesSnapshot } from '@/services/panel-preferences.service'
import { changePanelWidthFromRatio } from '@/lib/app-layout'
import { applicationFixture, hostSession } from './helpers/react-application'
import { foundationBrowser, flushFoundation } from './helpers/foundation-browser'
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn())
  vi.unstubAllGlobals()
})
const fixture = (saved: Partial<PanelPreferencesSnapshot> = {}) => panelsFixture(cleanup, saved)
const feature = panelFeature

it('会话各持标签与选择，重排和跨面板不创建或释放资源，最后标签关闭收起', async () => {
  const f = await fixture(),
    p = f.panels
  expect(p.openBrowser()).toBe(true)
  const a = p.current().side[0].id
  p.openBrowser()
  const b = p.current().side[1].id
  expect(p.move(b, 'side', a)).toBe(true)
  expect(p.current().side.map((t) => t.id)).toEqual([b, a])
  expect(p.move(a, 'bottom')).toBe(true)
  expect(p.current().bottomActive).toBe(a)
  f.app.workspace.selectSession('b')
  expect(p.current().side).toHaveLength(0)
  expect(p.current().bottom).toHaveLength(0)
  f.app.workspace.selectSession('a')
  expect(p.current().bottom[0].id).toBe(a)
  expect(f.services.browserRuntime.guest.clearNavigationHistory).not.toHaveBeenCalled()
  p.close([a])
  expect(p.current().bottomOpen).toBe(false)
  expect(f.app.browserRuntime.store.getState().tabs.has(b)).toBe(true)
  p.close([b])
  expect(p.current().open).toBe(false)
})
it('完整视图的主标签参与循环，作用域切换复位临时状态，左右和比例是偏好', async () => {
  const f = await fixture(),
    p = f.panels
  p.openBrowser()
  p.toggleFullView()
  expect(p.store.getState().fullView).toBe(true)
  p.adjacent(1)
  expect(p.store.getState().mainViewActive).toBe(true)
  p.adjacent(1)
  expect(p.store.getState().mainViewActive).toBe(false)
  p.swap()
  p.setRatio(0.6)
  p.setSize(700, 600)
  f.app.workspace.selectSession('b')
  expect(p.store.getState()).toMatchObject({
    fullView: false,
    mainViewActive: false,
    contentSide: 'left',
    ratio: 0.6
  })
  expect(f.prefs.writeContentSide).toHaveBeenCalledWith('left')
  expect(f.prefs.writeRatio).toHaveBeenCalledWith(0.6)
})
it('功能声明控制跨面板、单例和标签更新；撤销只移除标签、不再调用插件 dispose', async () => {
  const f = await fixture(),
    a = feature(f),
    b = feature(f, 'rightonly', ['side'])
  const p = f.panels
  p.openFeature('terminal')
  const id = p.current().side[0].id
  p.updateFeature<{ text: string }>('terminal', id, () => ({ text: 'draft' }))
  expect(p.move(id, 'bottom')).toBe(true)
  expect(p.current().bottom[0]).toMatchObject({ data: { text: 'draft' } })
  p.openFeature('rightonly')
  const right = p.current().side[0].id
  expect(p.move(right, 'bottom')).toBe(false)
  a.remove()
  expect(p.current().bottom).toHaveLength(0)
  expect(a.dispose).not.toHaveBeenCalled()
  p.close([right])
  expect(b.dispose).toHaveBeenCalledTimes(1)
})
it('旧版面板快照恢复浏览器 id/面板/活动项，保留未迁移字段，MCP与侧聊不旁路存储', async () => {
  const f = await fixture({
      scopes: {
        'chat:a': {
          tabs: [
            { kind: 'browser', id: 'browser:abc', url: 'https://example.test/', title: 'saved' },
            { kind: 'file', path: '/repo/a.ts' }
          ],
          activeIndex: 0,
          bottom: {
            tabs: [{ kind: 'subAgent', sessionId: 'child', label: 'child' }],
            activeIndex: 0
          },
          fileTreeOpen: false,
          review: { scope: 'staged' }
        }
      },
      openScopes: ['chat:a'],
      ratio: 500,
      contentSide: 'left'
    }),
    p = f.panels
  expect(p.current().side[0].id).toBe('browser:abc')
  expect(p.current().bottom[0].kind).toBe('subAgent')
  expect(p.current().open).toBe(true)
  // 旧版存的比例越界时按旧版的读法钳到 0.9；第一次量到工作区宽度时换成旧版实际画出的宽度
  // （1000 宽时旧版给对话留 440，右栏是 560），再转成新含义的比例。
  p.setSize(1000, 800)
  expect(changePanelWidthFromRatio(p.store.getState().ratio, 1000)).toBe(560)
  p.persist()
  const saved = f.prefs.writeScopes.mock.calls.at(-1)![0]['chat:a'] as any
  expect(saved.fileTreeOpen).toBe(false)
  expect(saved.review).toEqual({ scope: 'staged' })
  expect(saved.tabs).toContainEqual({ kind: 'file', path: '/repo/a.ts' })
  expect(JSON.stringify(saved)).not.toContain('webContentsId')
})
it('关闭和重开复用快照但只释放一次；设置时原生关闭不操作隐藏标签', async () => {
  const f = await fixture(),
    p = f.panels
  p.openBrowser('side', undefined, 'https://example.test/')
  const id = p.current().side[0].id
  p.close([id])
  expect(f.services.browserRuntime.guest.clearNavigationHistory).toHaveBeenCalledExactlyOnceWith(id)
  expect(p.reopen()).toBe(true)
  expect(p.current().side[0].id).toBe(id)
  f.shell.openSettings()
  f.shell.closeTab()
  expect(f.closeWindow).toHaveBeenCalledTimes(1)
  expect(p.current().side).toHaveLength(1)
})
it('固定功能作用域与聊天隔离，关闭最后一个默认标签不因 invalidate 重建', async () => {
  const f = await fixture(),
    a = feature(f, 'tool'),
    r = f.registry.store.getState().registrations[0]
  const remove = f.registry.register({
    ...r.feature,
    id: 'view',
    view: {
      component: () => null,
      rail: { label: () => '', icon: () => null, activeIcon: () => null, order: 0 },
      toolbar: { title: () => '' },
      sidePanel: 'tab'
    }
  })
  f.shell.openView('view')
  expect(f.panels.store.getState().scopeKey).toBe('feature:view')
  const id = f.panels.current().side[0].id
  f.panels.close([id])
  f.registry.invalidate()
  expect(f.panels.current().side).toHaveLength(0)
  f.shell.openHome()
  expect(f.panels.store.getState().scopeKey).toBe('chat:a')
  expect(f.panels.current().side).toHaveLength(0)
  remove()
  a.remove()
})
it('会话接替时底部标签位置和资源 id 保留，旧会话的布局不污染新会话', async () => {
  const f = await fixture(),
    p = f.panels
  p.openBrowser('bottom', undefined, 'https://example.test/')
  const id = p.current().bottom[0].id
  f.app.browserRuntime.moveSession('a', 'b')
  f.app.workspace.selectSession('b')
  expect(p.current().bottom[0]?.id).toBe(id)
  expect(p.current().side).toHaveLength(0)
  expect(f.app.browserRuntime.store.getState().tabs.get(id)?.sessionId).toBe('b')
})

it('晚注册的功能只补恢复自己的快照，重复通知不会重建浏览器或重复标签', async () => {
  const f = await fixture({
    scopes: {
      'chat:a': {
        tabs: [
          { kind: 'browser', id: 'browser:late', url: 'https://example.test/' },
          { kind: 'feature:late', data: { text: 'persisted' } }
        ],
        activeIndex: 0
      }
    }
  })
  expect(f.panels.current().side).toHaveLength(1)
  feature(f, 'late')
  expect(f.panels.current().side).toHaveLength(2)
  f.registry.invalidate()
  f.registry.invalidate()
  expect(f.panels.current().side).toHaveLength(2)
  expect(f.panels.current().side.find((t) => t.kind === 'feature:late')).toMatchObject({
    data: { text: 'persisted' }
  })
  expect(f.app.browserRuntime.store.getState().tabs.size).toBe(1)
})
it('主会话接替成组迁移插件、浏览器标签与底部排序，不在中间资源更新时复活旧布局', async () => {
  const f = await fixture()
  feature(f)
  f.panels.openFeature('terminal', 'bottom')
  const plugin = f.panels.current().bottom[0].id
  f.panels.openBrowser('bottom', plugin, 'https://example.test/')
  const browser = f.panels.current().bottom[1].id
  expect(await f.app.replacements.replace('a', 'b')).toBe(true)
  expect(f.panels.current().bottom.map((t) => t.id)).toEqual([plugin, browser])
  expect(f.panels.current().bottomActive).toBe(browser)
  expect(f.panels.store.getState().scopes.get('chat:a')).toBeUndefined()
  expect(f.app.browserRuntime.store.getState().tabs.get(browser)?.sessionId).toBe('b')
})

it('仅借用浏览器的固定视图不在空右栏显示控制，也不能混入功能标签', async () => {
  const f = await fixture()
  feature(f)
  f.registry.register({
    id: 'view',
    name: () => '',
    description: () => '',
    view: {
      component: () => null,
      rail: { label: () => '', icon: () => null, activeIcon: () => null, order: 0 },
      toolbar: { title: () => '' },
      sidePanel: 'browser'
    }
  })
  f.shell.openView('view')
  expect(f.panels.store.getState().available).toBe(false)
  expect(f.panels.openBrowser('side', undefined, 'https://example.test/')).toBe(true)
  expect(f.panels.store.getState().available).toBe(true)
  expect(f.panels.openFeature('terminal')).toBe(false)
  f.panels.close(f.panels.current().side.map((t) => t.id))
  expect(f.panels.store.getState().available).toBe(false)
})
it('新标签工具在原位置替换，打开失败保留空白，空白不进入重开栈或快照', async () => {
  const f = await fixture(); feature(f); const p = f.panels; p.openBrowser('bottom'); const blank = p.current().bottomActive!
  p.replaceBlank(blank, () => false); expect(p.find(blank)).toBeDefined()
  p.replaceBlank(blank, () => p.openFeature('terminal', 'bottom')); expect(p.find(blank)).toBeUndefined(); expect(p.current().bottom[0].kind).toBe('feature:terminal')
  p.openBrowser('side'); const empty = p.current().sideActive!; await flushFoundation(); const saved = f.prefs.writeScopes.mock.calls.at(-1)![0]; expect(JSON.stringify(saved)).not.toContain(empty)
  p.close([empty]); expect(p.reopen()).toBe(false)
})
it('右栏还有网页时，新标签页换成别的标签后选中新标签，不被浏览器运行时接替的网页抢走', async () => {
  const f = await fixture(); feature(f); const p = f.panels
  expect(p.openBrowser('side', undefined, 'https://example.test/')).toBe(true); const page = p.current().sideActive!
  p.openBrowser('side'); const blank = p.current().sideActive!
  p.replaceBlank(blank, () => p.openFeature('terminal', 'side'))
  expect(p.find(blank)).toBeUndefined()
  expect(p.current().side.map(tab => tab.id === page ? 'page' : tab.kind)).toEqual(['page', 'feature:terminal'])
  expect(p.find(p.current().sideActive!)?.tab.kind).toBe('feature:terminal')
})

it('启动完成前不提前恢复作用域，归档会话不开放底栏，接替与恢复都传递目标会话', async () => {
  foundationBrowser()
  let finishArchive!: () => void
  const archiveWait = new Promise<void>((resolve) => {
    finishArchive = resolve
  })
  const f = applicationFixture()
  f.services.session.archive.mockImplementationOnce(() => archiveWait)
  const catalog = {
    ready: true,
    sessions: [
      hostSession('a', { cwd: '/repo' }),
      hostSession('b', { cwd: '/repo' }),
      hostSession('archived', { cwd: '/repo', archived: true })
    ],
    sideChats: [hostSession('orphan-side', { ephemeralKind: 'sideChat' })]
  }
  f.services.session.onCatalogChanged.mockImplementation((handler) => {
    handler(catalog)
    return () => {}
  })
  const app = createApplication(f.services)
  const registry = createFeatureRegistry(),
    features = createFeatureHost(registry, app)
  features.start()
  const restore = vi.fn(
    (saved: Record<string, unknown>, context?: { sessionId?: string }) => ({
      sessionId: context?.sessionId ?? saved.sessionId,
      contentId: saved.contentId
    })
  )
  const transferSession = vi.fn(
    (data: { sessionId: string; contentId: string }, fromId: string, toId: string) =>
      data.sessionId === fromId ? { ...data, sessionId: toId } : data
  )
  registry.register({
    id: 'terminal',
    name: () => 'terminal',
    description: () => 'terminal',
    sidePanelTab: {
      component: () => null,
      icon: () => null,
      title: () => 'terminal',
      surfaces: ['bottom', 'side'],
      create: {
        label: () => 'terminal',
        available: () => true,
        data: () => ({ sessionId: 'a', contentId: 'c1' })
      },
      persist: { save: (data) => data, restore },
      transferSession
    }
  })
  const prefs = {
    read: () => ({
      scopes: {
        'chat:a': {
          tabs: [],
          activeIndex: 0,
          bottom: {
            tabs: [{ kind: 'feature:terminal', data: { sessionId: 'legacy-old', contentId: 'c0' } }],
            activeIndex: 0
          }
        },
        'chat:archived': {
          tabs: [{ kind: 'feature:terminal', data: { sessionId: 'archived', contentId: 'ca' } }],
          activeIndex: 0
        }
      },
      openScopes: ['chat:a'],
      ratio: 0.35,
      contentSide: 'right' as const,
      skipSideChatConfirmation: false
    }),
    writeScopes: vi.fn(),
    writeOpenScopes: vi.fn(),
    writeRatio: vi.fn(),
    writeContentSide: vi.fn(),
    writeSkipSideChatConfirmation: vi.fn()
  }
  const shell = createShell(app, features, vi.fn(async () => {}), { panelPreferences: prefs })
  cleanup.push(() => {
    shell.dispose()
    features.dispose()
    registry.dispose()
    app.dispose()
  })
  await flushFoundation()
  app.workspace.selectSession('a')
  await flushFoundation()
  expect(app.workspace.store.getState().ready).toBe(true)
  expect(app.store.getState().phase).toBe('starting')
  expect(shell.panels.current().bottom).toHaveLength(0)
  expect(restore).not.toHaveBeenCalled()

  finishArchive()
  await app.ready
  await flushFoundation()
  expect(restore).toHaveBeenCalledWith(
    { sessionId: 'legacy-old', contentId: 'c0' },
    { sessionId: 'a' }
  )
  expect(shell.panels.current().bottom[0]).toMatchObject({
    kind: 'feature:terminal',
    data: { sessionId: 'a', contentId: 'c0' }
  })

  expect(await app.replacements.replace('a', 'b')).toBe(true)
  expect(transferSession).toHaveBeenCalledWith({ sessionId: 'a', contentId: 'c0' }, 'a', 'b')
  expect(shell.panels.current().bottom[0]).toMatchObject({
    kind: 'feature:terminal',
    data: { sessionId: 'b', contentId: 'c0' }
  })

  app.workspace.selectSession('archived', { readOnlyArchived: true })
  expect(shell.panels.store.getState().bottomAvailable).toBe(false)
  expect(shell.panels.current().side).toHaveLength(0)
})
it('托管会话的功能视图：主列与右栏跟着视图的会话，首页的当前会话不变，打开属于它的内容也不跳回首页', async () => {
  const f = await fixture()
  let hosted: string | null = null
  f.registry.register({
    id: 'host',
    name: () => '',
    description: () => '',
    view: {
      component: () => null,
      rail: { label: () => '', icon: () => null, activeIcon: () => null, order: 0 },
      toolbar: { title: () => '' },
      session: () => hosted
    }
  })
  f.shell.openView('host')
  expect(f.panels.hosting()).toBe(true)
  expect(f.panels.mainSessionId()).toBeNull()
  expect(f.panels.store.getState().scopeKey).toBeNull()
  hosted = 'b'
  f.registry.invalidate()
  expect(f.panels.store.getState().mainSessionId).toBe('b')
  expect(f.panels.store.getState().scopeKey).toBe('chat:b')
  expect(f.panels.store.getState().bottomAvailable).toBe(true)
  f.panels.openFile('README.md', 'b')
  expect(f.shell.features.store.getState().view).toBe('feature:host')
  expect(f.app.workspace.store.getState().currentSessionId).toBe('a')
  f.shell.openHome()
  expect(f.panels.hosting()).toBe(false)
  expect(f.panels.store.getState().scopeKey).toBe('chat:a')
})
