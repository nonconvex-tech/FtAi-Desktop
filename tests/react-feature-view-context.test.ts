// @vitest-environment jsdom
import { act, createElement as h, type ComponentType } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { FeatureRailBadge, FeatureView } from '@ftai/plugin-sdk/features'
import { AppShell } from '@/components/react/AppShell'
import { hostSession } from './helpers/react-application'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanups.splice(0)) await dispose(); vi.unstubAllGlobals() })

const Icon = () => null
const List: ComponentType = () => h('aside', null, h('div', { 'data-own-list': '' }))

/** 整个外壳接上一个自带列表的功能，本机会话有两条可选。 */
async function fixture(view: Partial<FeatureView> = {}, badge?: () => FeatureRailBadge | null) {
  const f = await renderFixture()
  cleanups.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
  f.registry.register({
    id: 'sample', name: () => 'Sample', description: () => 'Sample',
    view: {
      component: () => null, context: List, toolbar: { title: () => 'Sample' },
      rail: { label: () => 'Sample', icon: Icon, activeIcon: Icon, order: 50, ...(badge && { badge }) },
      ...view,
    },
  })
  await f.render(h(AppShell, { application: f.app, features: f.features, shell: f.shell }))
  const selected = () => [...f.shell.sidebar.store.getState().selection]
  return {
    ...f,
    selected,
    async open() { await act(async () => { f.shell.openView('sample') }); await settleRender() },
    async home() { await act(async () => { f.shell.openHome() }); await settleRender() },
    async selectBoth() {
      await act(async () => { f.shell.sidebar.select('a', 'toggle'); f.shell.sidebar.select('b', 'toggle') })
      expect(selected()).toEqual(['a', 'b'])
    },
    /** 会话行还挂着；读屏与键盘够不够得到。 */
    listReachable() {
      const row = f.el.querySelector('[data-session-row="a"]')
      expect(row).not.toBeNull()
      return !row!.closest('[inert]')
    },
    batchBar: () => f.el.querySelector('[data-sidebar-batch]'),
    attentionToggle: () => f.el.querySelector(`[aria-label="${f.app.foundation.messages.t('sidebar.attention.toggle')}"]`),
    entry: () => f.el.querySelector('[data-feature-tip="rail:feature:sample"]'),
  }
}

it('独占侧栏的视图：会话列表保活但够不到，只管它的控件收起，先前的多选清空且返回后不复活', async () => {
  const f = await fixture({ contextLayout: 'replace' })
  await f.selectBoth()
  expect(f.batchBar()).not.toBeNull()

  await f.open()
  expect(f.el.querySelector('[data-own-list]')).not.toBeNull()
  expect(f.listReachable()).toBe(false)
  expect(f.selected()).toEqual([])
  expect(f.batchBar()).toBeNull()
  expect(f.attentionToggle()).toBeNull()

  await f.home()
  expect(f.el.querySelector('[data-own-list]')).toBeNull()
  expect(f.listReachable()).toBe(true)
  expect(f.selected()).toEqual([])
  expect(f.attentionToggle()).not.toBeNull()
})

it('缺省摆法不变：会话列表、多选与「需要处理」开关都还在', async () => {
  const f = await fixture()
  await f.selectBoth()
  await f.open()
  expect(f.el.querySelector('[data-own-list]')).not.toBeNull()
  expect(f.listReachable()).toBe(true)
  expect(f.selected()).toEqual(['a', 'b'])
  expect(f.batchBar()).not.toBeNull()
  expect(f.attentionToggle()).not.toBeNull()
})

it('独占侧栏的列表渲染出错时给出重试，不留空白', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let broken = true
  const Flaky: ComponentType = () => { if (broken) throw new Error('boom'); return h(List) }
  const f = await fixture({ context: Flaky, contextLayout: 'replace' })
  await f.open()
  const retry = [...f.el.querySelectorAll('button')].find((button) => button.textContent === f.app.foundation.messages.t('common.retry'))
  expect(retry).toBeDefined()
  broken = false
  await act(async () => retry!.click())
  expect(f.el.querySelector('[data-own-list]')).not.toBeNull()
})

it('导航入口的圆点按返回值出现与撤下，原因并入入口的可访问名称', async () => {
  let badge: FeatureRailBadge | null = null
  const f = await fixture({}, () => badge)
  expect(f.entry()?.getAttribute('aria-label')).toBeNull()
  badge = { label: 'Two unread' }
  await act(async () => f.registry.invalidate())
  expect(f.entry()?.getAttribute('aria-label')).toContain('Two unread')
  badge = null
  await act(async () => f.registry.invalidate())
  expect(f.entry()?.getAttribute('aria-label')).toBeNull()
})
