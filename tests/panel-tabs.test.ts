// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { openDialogs } from '@/lib/open-dialogs'
import { hostSession } from './helpers/react-application'
import { panelFeature, panelsFixture } from './helpers/react-panels'

const cleanup: (() => void)[] = []
afterEach(() => {
  cleanup.splice(0).reverse().forEach(dispose => dispose())
  vi.unstubAllGlobals()
})

it('面板按会话恢复原有选择和顺序，插件晚注册也不会丢失标签或重复审阅', async () => {
  const file = { kind: 'file', path: '/repo/index.ts' }
  const review = { kind: 'review' }
  const terminal = { kind: 'feature:terminal', data: { sessionId: 'a', contentId: 'abc', cwd: '/repo' } }
  const browser = { kind: 'browser', id: 'browser:test', url: 'https://example.test/' }
  const f = await panelsFixture(cleanup, {
    openScopes: ['chat:a'],
    scopes: {
      'chat:a': { tabs: [file, review], activeIndex: 1, bottom: { tabs: [terminal, { kind: 'review' }, browser], activeIndex: 0 } },
      'chat:b': { bottom: { tabs: [review, { kind: 'file', path: '/other/b.ts' }], activeIndex: 1 } }
    }
  })
  const { panels } = f
  panels.persist()
  const saved = f.prefs.writeScopes.mock.lastCall![0]
  expect(saved['chat:a'].tabs).toMatchObject([file, review, terminal, browser])
  expect(saved['chat:a']).not.toHaveProperty('bottom')
  expect(saved['chat:b'].tabs).toMatchObject([review, { kind: 'file' }])
  panelFeature(f, 'terminal', ['bottom'])
  const { side, sideActive, open } = panels.current()
  expect(side.map(tab => tab.kind)).toEqual(['file', 'review', 'feature:terminal', 'browser'])
  expect(side[2]).toMatchObject(terminal)
  expect({ sideActive, open }).toEqual({ sideActive: side[1].id, open: true })
  f.app.workspace.selectSession('b')
  expect(panels.current().sideActive).toBe(panels.current().side[1].id)
})

it('唤起终端复用当前会话的标签，收起或完整视图下仍可切回，强制新建互不影响', async () => {
  const f = await panelsFixture(cleanup)
  const { panels, app } = f
  const focus = () => app.foundation.keybindings.run('focusTerminal')
  expect(focus()).toBe(false)
  panelFeature(f)
  expect(focus()).toBe(true)
  const first = panels.current().sideActive!
  expect(panels.find(first)?.tab.kind).toBe('feature:terminal')
  panels.openBrowser()
  panels.toggleSide()
  expect(focus()).toBe(true)
  expect(panels.current()).toMatchObject({ open: true, sideActive: first })
  panels.openFeature('terminal')
  const second = panels.current().sideActive!
  expect(second).not.toBe(first)
  panels.toggleFullView()
  panels.showMainView()
  focus()
  expect(panels.view()).toMatchObject({ full: true, main: false, tabs: true })
  expect(panels.current().sideActive).toBe(second)
  expect(panels.current().side.map(tab => tab.kind)).toEqual(['feature:terminal', 'browser', 'feature:terminal'])
  app.workspace.selectSession('b')
  focus()
  expect(panels.current().sideActive).not.toBe(second)
  expect(panels.current().side.map(tab => tab.kind)).toEqual(['feature:terminal'])
  f.shell.openSettings()
  expect(focus()).toBe(false)
})

it('未声明可用位置的插件不开放入口，延迟注册不会覆盖用户的新选择', async () => {
  const f = await panelsFixture(cleanup, {
    scopes: { 'chat:a': { tabs: [{ kind: 'feature:late', data: {} }, { kind: 'review' }], activeIndex: 0 } }
  })
  panelFeature(f, 'disabled', [])
  expect(f.panels.openFeature('disabled')).toBe(false)
  f.panels.openFile('/repo/a.ts')
  const selected = f.panels.current().sideActive
  panelFeature(f, 'late', ['bottom'])
  expect(f.panels.current().side.map(t => t.kind)).toEqual(['feature:late', 'review', 'file'])
  expect(f.panels.current().sideActive).toBe(selected)
})

it('插件在会话之后注册也能找回原来选中的标签，不抢占右栏开关', async () => {
  const f = await panelsFixture(cleanup, {
    scopes: { 'chat:a': { tabs: [{ kind: 'review' }, { kind: 'feature:late', data: { value: 7 } }], activeIndex: 1 } }
  })
  const { panels, prefs } = f
  panels.persist()
  expect(prefs.writeScopes.mock.lastCall![0]['chat:a'].activeIndex).toBe(1)
  panelFeature(f, 'late')
  const scope = panels.current()
  expect(scope.open).toBe(false)
  expect(scope.side.find(tab => tab.id === scope.sideActive)).toMatchObject({ kind: 'feature:late', data: { value: 7 } })
})

it('排序后关闭再恢复，仍以同一会话中在场的右邻居定位', async () => {
  const { panels } = await panelsFixture(cleanup)
  panels.openFile('/repo/a.ts')
  panels.openFile('/repo/b.ts')
  panels.openReview()
  const [a, b, review] = panels.current().side
  panels.move(review.id, a.id)
  panels.close([a.id])
  expect(panels.reopen()).toBe(true)
  const side = panels.current().side
  expect(side).toMatchObject([{ id: review.id }, { kind: 'file', path: '/repo/a.ts' }, { id: b.id }])
  expect(panels.current().sideActive).toBe(side[1].id)
})

it('关闭标签只换当前标签：不离开主视图，也不算用户去看接替的标签', async () => {
  const { panels } = await panelsFixture(cleanup)
  for (const name of ['a', 'b', 'c', 'd']) panels.openFile(`/repo/${name}.ts`)
  const [a, b, c, d] = panels.current().side, { focusRevision } = panels.store.getState()
  panels.close([a.id])
  expect(panels.view()).toMatchObject({ active: d.id, tabs: true })
  expect(panels.takeSuccession(d.id)).toBe(false)
  panels.close([d.id])
  expect(panels.view().active).toBe(c.id)
  // 只有接替的那一次要让出焦点，之后再显示照常
  expect([panels.takeSuccession(c.id), panels.takeSuccession(c.id)]).toEqual([true, false])
  panels.toggleFullView()
  panels.showMainView()
  panels.close([c.id])
  expect(panels.view()).toEqual({ open: true, full: true, main: true, tabs: false, active: b.id })
  expect(panels.store.getState().focusRevision).toBe(focusRevision)
  panels.close([b.id])
  expect(panels.view()).toEqual({ open: false, full: false, main: true, tabs: false, active: null })
})

it('看不见标签时，关闭其他标签与 ⌘W 都不动它们', async () => {
  const f = await panelsFixture(cleanup), { panels, shell, closeWindow } = f
  for (const name of ['a', 'b', 'c']) panels.openFile(`/repo/${name}.ts`)
  panels.toggleSide()
  panels.shortcut('close-other-tabs')
  expect(panels.current().side).toHaveLength(3)
  panels.toggleFullView()
  panels.showMainView()
  panels.shortcut('close-other-tabs')
  shell.closeTab()
  expect(panels.current().side).toHaveLength(3)
  expect(closeWindow).not.toHaveBeenCalled()
  panels.toggleFullView()
  panels.shortcut('close-other-tabs')
  expect(panels.current().side).toMatchObject([{ path: '/repo/c.ts' }])
  // 没有看得见的标签时 ⌘W 才关窗口
  panels.toggleSide()
  shell.closeTab()
  expect(closeWindow).toHaveBeenCalledOnce()
})

it('对话框开着时 ⌘W 不关背后的标签', async () => {
  const { panels, shell, closeWindow } = await panelsFixture(cleanup)
  panels.openFile('/repo/a.ts')
  const release = openDialogs.register()
  shell.closeTab()
  release()
  expect(panels.current().side).toHaveLength(1)
  shell.closeTab()
  expect(panels.current().side).toHaveLength(0)
  expect(closeWindow).not.toHaveBeenCalled()
})

it('重新打开关掉的标签：已经开着的跳过，接着恢复再前一个', async () => {
  const { panels } = await panelsFixture(cleanup)
  for (const name of ['a', 'b', 'c']) panels.openFile(`/repo/${name}.ts`)
  const [a, b] = panels.current().side
  panels.close([a.id])
  panels.close([b.id])
  panels.openFile('/repo/b.ts')
  expect(panels.reopen()).toBe(true)
  expect(panels.find(panels.view().active!)?.tab).toMatchObject({ path: '/repo/a.ts' })
  expect(panels.reopen()).toBe(false)
})

it('各种标签存下后再启动，内容、顺序、当前项和开合都不变；关掉的能逐个重新打开', async () => {
  const f = await panelsFixture(cleanup), { panels, app, prefs } = f
  panelFeature(f, 'notes')
  panels.openFile('/repo/a.ts')
  panels.openReview()
  panels.openBrowser(undefined, 'https://example.test/x')
  app.subAgents.open({ sessionId: 'child', parentId: 'a', label: '调研', cwd: '/repo' })
  panels.openFeature('notes', { text: 'hi' })
  panels.activate(panels.current().side[1].id)
  panels.toggleTree()
  const shape = (current = panels.current()) => ({ open: current.open, tree: current.treeOpen, active: current.side.findIndex(tab => tab.id === current.sideActive), kinds: current.side.map(tab => tab.kind) })
  const kinds = ['file', 'review', 'browser', 'subAgent', 'feature:notes']
  expect(shape()).toEqual({ open: true, tree: true, active: 1, kinds })
  panels.persist()
  const next = await panelsFixture(cleanup, { scopes: prefs.writeScopes.mock.lastCall![0], openScopes: prefs.writeOpenScopes.mock.lastCall![0] })
  panelFeature(next, 'notes')
  expect(shape(next.panels.current())).toEqual({ open: true, tree: true, active: 1, kinds })
  expect(next.panels.current().side).toMatchObject([{ path: '/repo/a.ts' }, {}, {}, { sessionId: 'child', label: '调研', cwd: '/repo' }, { data: { text: 'hi' } }])
  expect([...next.app.browserRuntime.store.getState().tabs.values()]).toMatchObject([{ url: 'https://example.test/x' }])

  panels.close(panels.current().side.map(tab => tab.id))
  expect(shape()).toMatchObject({ open: false, kinds: [] })
  for (let i = 0; i < kinds.length; i++) expect(panels.reopen()).toBe(true)
  expect(shape().kinds.sort()).toEqual([...kinds].sort())
  expect(panels.reopen()).toBe(false)
})

it('标签跟着背后的资源走：资源没了就去掉，关标签时释放资源', async () => {
  const f = await panelsFixture(cleanup), { panels, app } = f
  const plugin = panelFeature(f, 'notes')
  panels.openBrowser(undefined, 'https://example.test/x')
  panels.openBrowser(undefined, 'https://example.test/y')
  panels.openFeature('notes', { text: '1' })
  panels.openFeature('notes', { text: '2' })
  const [x, y, first] = panels.current().side, browsers = () => [...app.browserRuntime.store.getState().tabs.keys()]
  app.browserRuntime.closeTab(x.id)
  expect(panels.find(x.id)).toBeUndefined()
  panels.close([y.id, first.id])
  expect(browsers()).toEqual([])
  expect(plugin.dispose).toHaveBeenCalledExactlyOnceWith({ id: first.id, kind: 'feature:notes', data: { text: '1' } })
  // 插件撤销由插件自己回收，不再调用它的 dispose
  plugin.remove()
  expect(panels.current().side).toEqual([])
  expect(plugin.dispose).toHaveBeenCalledOnce()
})

it('编辑重发换了会话，标签原样跟过去，正看着的那个不变', async () => {
  const f = await panelsFixture(cleanup), { panels, app } = f
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { cwd: '/repo' }), hostSession('next', { cwd: '/repo' })], sideChats: [] })
  panels.openFile('/repo/a.ts')
  panels.openReview()
  panels.openBrowser(undefined, 'https://example.test/x')
  panels.activate(panels.current().side[0].id)
  const before = panels.current()
  expect(await app.replacements.replace('a', 'next')).toBe(true)
  expect(panels.store.getState().scopeKey).toBe('chat:next')
  expect(panels.current()).toEqual({ ...before, side: before.side.map(tab => ({ ...tab, ownerId: 'next' })) })
  expect(panels.store.getState().scopes.has('chat:a')).toBe(false)
})
