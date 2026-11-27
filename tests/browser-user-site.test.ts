// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { AGENT_ECHO_WINDOW_MS } from '@/lib/browser/agent/browser-user-priority'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'
const cleanup: (() => void)[] = []
afterEach(() => { cleanup.splice(0).forEach(dispose => dispose()); vi.restoreAllMocks(); document.body.replaceChildren() })
async function fixture(url = 'https://user.example/inbox', agent = false) {
  const f = await browserRuntimeFixture(cleanup), backends = await f.context(), tab = f.runtime.openUserTab('a', url, agent ? { openedBy: 'agent' } : undefined)!, frame = f.layer.querySelector('webview')!
  f.ready(frame)
  const commit = (url: string) => frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url }))
  const pageNavigate = (url: string) => { frame.dispatchEvent(new Event('will-navigate')); commit(url) }
  return { ...f, tab, frame, backends, commit, pageNavigate, origin: () => f.runtime.store.getState().tabs.get(tab.id)?.userSiteOrigin ?? null }
}
it.each([['https://user.example/inbox','https://user.example'], ['https://USER.example:443/x','https://user.example'], ['about:blank',null]] as const)('用户开 %s，记录规范化授权站点 %s', async (url, expected) => {
  const f = await fixture(url); expect(f.origin()).toBe(expected)
})
it('UI 地址栏/前后退导航完成后，记录最终重定向的站点', async () => {
  const f = await fixture(); f.runtime.navigate(f.tab.id, 'https://new.example'); f.commit('https://redirect.example/path')
  expect(f.origin()).toBe('https://redirect.example')
})
it('UI 的明确导航不受 Agent 动作回声影响', async () => {
  const f = await fixture(); f.backends.builtin.noteAgentAction(f.tab.id); f.runtime.navigate(f.tab.id, 'https://ui.example'); f.commit('https://ui.example')
  expect(f.origin()).toBe('https://ui.example')
})
it('页面导航在 Agent 控制或回声窗口内不改用户站点，过窗后才接受', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000), f = await fixture()
  await f.backends.builtin.resolveTab(f.tab.id); f.backends.builtin.noteAgentAction(f.tab.id)
  f.pageNavigate('https://agent.example'); expect(f.origin()).toBe('https://user.example')
  f.executor.finishTurn('a', 'a:1', true); f.pageNavigate('https://echo.example'); expect(f.origin()).toBe('https://user.example')
  now.mockReturnValue(1000 + AGENT_ECHO_WINDOW_MS + 1); f.pageNavigate('https://user-next.example'); expect(f.origin()).toBe('https://user-next.example')
})
it('没有待定用户导航的提交不改授权站点，一次用户导航只认一次', async () => {
  const f = await fixture(); f.commit('https://programmatic.example'); expect(f.origin()).toBe('https://user.example')
  f.runtime.navigate(f.tab.id, 'https://first.example'); f.commit('https://first.example'); f.commit('https://second.example')
  expect(f.origin()).toBe('https://first.example')
})
it('没有 Agent 动作时的页面脚本跳转按用户站点处理，保留已确认的原行为', async () => {
  const f = await fixture(); f.pageNavigate('https://script.example'); expect(f.origin()).toBe('https://script.example')
})
it('Agent 页不因用户在其中导航而获得用户站点；空白页和未知标签没有授权站点', async () => {
  const f = await fixture('about:blank', true); f.runtime.navigate(f.tab.id, 'https://user.example'); f.commit('https://user.example')
  expect(f.origin()).toBeNull(); expect(f.backends.builtin.userSiteOrigin('browser:unknown')).toBeNull()
})
