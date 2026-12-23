import { afterEach, expect, it, vi } from 'vitest'
import type { Place } from '@/lib/shell-place'
import { panelsFixture } from './helpers/react-panels'
import { flushFoundation } from './helpers/foundation-browser'
import { viewFeature } from './helpers/view-feature'

const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); vi.unstubAllGlobals() })

const settingsPage = { label: () => '设置', icon: () => null, group: 'integrations', order: 1, component: () => null } as const

async function fixture() {
  const f = await panelsFixture(cleanup)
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
  expect(seen.places).toEqual([{ page: { kind: 'chat' }, settings: null }])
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
  expect(f.shell.store.getState()).toEqual({ page: { kind: 'chat' }, settings: null })
})

it('后退回到功能页时恢复它自己的内部位置，关掉的位置跳过', async () => {
  const f = await fixture()
  let tab = '甲'
  const closed = new Set<string>()
  f.registry.register(viewFeature('tabs', { history: { current: () => tab, restore: key => { tab = key }, isRestorable: key => !closed.has(key) } }))
  f.shell.openView('tabs')
  await flushFoundation()
  for (const next of ['乙', '丙']) { tab = next; f.registry.invalidate(); await flushFoundation() }
  f.shell.openAutomations()
  f.shell.openHome()
  await flushFoundation()
  closed.add('丙')
  f.shell.history.back()
  expect(f.shell.store.getState().page).toEqual({ kind: 'feature', id: 'tabs' })
  expect(tab).toBe('乙')
})
