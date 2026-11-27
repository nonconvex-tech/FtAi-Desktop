// @vitest-environment jsdom
// agent 开的内置浏览器标签打开本机文件（file://）。
//
// agent 的导航策略放行 file:（见 `@shared/browser/agent/browser-url-policy`：本地产物预览要用），
// 标签状态也要认它：不认的话标签地址一直是空白页，webview 按空白页被平移出容器，
// 侧栏、给模型的标签列表与画中画都拿不到这个页面（画中画取流一帧不出，等满 10 秒超时）。
// 网页自己发起的跳转与弹窗仍只认 http(s)，本机文件只能由 agent 或用户主动打开。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); document.body.innerHTML = '' })

const REPORT = 'file:///Users/me/site/report.html'
const navigate = (frame: Element, url: string) => frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url }))
const navigateInPage = (frame: Element, url: string) => frame.dispatchEvent(Object.assign(new Event('did-navigate-in-page'), { url, isMainFrame: true }))

async function setup() {
  const f = await browserRuntimeFixture(cleanup)
  const tab = (id: string) => f.runtime.store.getState().tabs.get(id)!
  return { ...f, tab }
}

describe('场景：agent 在内置浏览器里打开本机的网页文件', () => {
  it('标签地址记成这个文件，给模型的标签列表里也是它', async () => {
    const f = await setup(), { backends, target, frame } = await f.open()
    navigate(frame, REPORT)
    expect(f.tab(target.tabId).url).toBe(REPORT)
    expect(backends.builtin.listTabs()).toEqual([expect.objectContaining({ id: target.tabId, url: REPORT })])
  })

  it('webview 按网页摆放，不当空白页平移出容器（画中画据此才能取到画面）', async () => {
    const f = await setup(), { frame } = await f.open()
    expect((frame as HTMLElement).style.transform).toBe('translateX(-200vw)')
    navigate(frame, REPORT)
    expect((frame as HTMLElement).style.transform).toBe('')
  })

  it('在本机文件里跳锚点，地址跟着变', async () => {
    const f = await setup(), { target, frame } = await f.open()
    navigate(frame, REPORT)
    navigateInPage(frame, `${REPORT}#summary`)
    expect(f.tab(target.tabId).url).toBe(`${REPORT}#summary`)
  })

  it('从本机文件点链接打开网上的页面，照常记下', async () => {
    const f = await setup(), { target, frame } = await f.open()
    navigate(frame, REPORT)
    navigate(frame, 'https://proof.test/')
    expect(f.tab(target.tabId).url).toBe('https://proof.test/')
  })
})

describe('边界：其他协议与网页自己发起的打开仍然不认', () => {
  it.each([
    ['浏览器内部页', 'chrome://settings/'],
    ['data 网址', 'data:text/html,<p>x</p>'],
    ['javascript 网址', 'javascript:alert(1)'],
  ])('agent 标签落到%s时，地址保持原来的网页', async (_name, url) => {
    const f = await setup(), { target, frame } = await f.open()
    navigate(frame, 'https://proof.test/')
    navigate(frame, url)
    expect(f.tab(target.tabId).url).toBe('https://proof.test/')
  })

  it('网页要弹出本机文件的新窗口时，不开新标签', async () => {
    const f = await setup(), { target } = await f.open()
    const before = f.runtime.store.getState().tabs.size
    f.event({ type: 'open-url', guestWebContentsId: target.webContentsId, url: REPORT, activate: true })
    expect(f.runtime.store.getState().tabs.size).toBe(before)
  })
})
