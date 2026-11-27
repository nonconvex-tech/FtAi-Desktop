// @vitest-environment jsdom
// 画中画的内置浏览器画面源：agent 开标签不展开侧栏、卡片字段、光标换算、取流放法、取流失败与资源回收、被压掉的判据。
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'
import { browserRuntimeFixture } from './helpers/react-browser-runtime'
import { deferred } from './helpers/react-application'
import { logger } from '@/lib/logger'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); document.body.innerHTML = ''; vi.useRealTimers(); vi.restoreAllMocks() })
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

/** getUserMedia 拿到的流：jsdom 里没有 MediaStream，只替身停轨道这一项。 */
function fakeStream() {
  // 真实的 MediaStreamTrack 一定有 addEventListener（实现直接调用它监听 ended），假轨道用 EventTarget 补上。
  const track = Object.assign(new EventTarget(), { kind: 'video', stop: vi.fn() })
  return { track, stream: { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream }
}

/**
 * 让容器里的视频出第一帧：readyState 置为 2（HAVE_CURRENT_DATA）并派发 loadeddata。
 * 第一帧画出来才算有画面，画面源这时才把视频交给画中画（`mount` 的 `onPicture`）。
 */
function paint(pip: HTMLElement) {
  const video = pip.querySelector('video')
  if (!video) throw new Error('容器里还没有视频')
  Object.defineProperty(video, 'readyState', { configurable: true, get: () => 2 })
  video.dispatchEvent(new Event('loadeddata'))
}

async function setup(options: Parameters<typeof browserRuntimeFixture>[1] = {}) {
  const f = await browserRuntimeFixture(cleanup, options)
  const streams: ReturnType<typeof fakeStream>[] = []
  const openStream = vi.fn(async (_webContentsId: number): Promise<MediaStream | null> => { const item = fakeStream(); streams.push(item); return item.stream })
  ;(f.services.guest as { openStream?: typeof openStream }).openStream = openStream
  const state = () => f.runtime.store.getState()
  /** 订阅一个会话的卡片；cards() 是最近一次推来的整组。 */
  function watch(sessionId = 'a') {
    const listener = vi.fn<(cards: readonly AgentViewCard[]) => void>()
    const stop = f.runtime.viewSource.watch(sessionId, listener)
    cleanup.push(stop)
    return { listener, stop, cards: (): readonly AgentViewCard[] => listener.mock.calls.at(-1)?.[0] ?? [], card: (id: string) => (listener.mock.calls.at(-1)?.[0] ?? []).find(card => card.id === id) }
  }
  /** 画面源经 `onPicture` 交给画中画的画面，按容器记最近一次交的；没交过、交了 null 都是没画面。 */
  const pictures = new Map<HTMLElement, HTMLVideoElement | HTMLCanvasElement | null>()
  /** 像画中画核心一样挂一路：给容器（不给就新建一个）和记画面的 `onPicture`，返回停止函数。 */
  function mount(card: AgentViewCard, container: HTMLElement = document.createElement('div')) {
    return card.mount(container, picture => { pictures.set(container, picture) })
  }
  /** 这个容器此刻有没有画面（画面源最近一次交的不是 null）。交出的画面必须还挂在容器里：撤掉视频之前要先交 null。 */
  function showing(container: HTMLElement) {
    const picture = pictures.get(container) ?? null
    if (picture) expect(picture.parentElement, '交出的画面挂在这个容器里').toBe(container)
    return picture !== null
  }
  const guestBox = (frame: Element) => frame.parentElement as HTMLElement
  /** webview 此刻落点的宽高（CSS 像素），也就是 Guest 视口。 */
  const size = (frame: Element) => ({ width: parseFloat(guestBox(frame).style.width), height: parseFloat(guestBox(frame).style.height) })
  const inViewport = (frame: Element) => { const left = parseFloat(guestBox(frame).style.left); return left >= 0 && left < window.innerWidth }
  /** agent 开一个标签并停在真实网页上（空白页的 webview 会被平移出容器，取流用例不用它）。 */
  async function openPage(sessionId = 'a', turn = 1) {
    const opened = await f.open(sessionId, turn)
    opened.frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://proof.test/' }))
    return opened
  }
  return { ...f, openStream, streams, state, watch, mount, showing, guestBox, size, inViewport, openPage }
}

/** 用户自己开的标签，这一轮被 agent 读过：轮末只释放、不关，卡片的去留只看画面源。 */
async function userTabUsed(f: Awaited<ReturnType<typeof setup>>, turn = 1) {
  const tab = f.runtime.openUserTab('a', 'https://user.test/')!
  const webContentsId = f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
  const backends = await f.context('a', turn)
  expect(await backends.builtin.resolveTab(tab.id)).toMatchObject({ status: 'ok' })
  return { tabId: tab.id, webContentsId }
}

describe('场景：侧栏收着，agent 在本对话里开始操控内置浏览器', () => {
  it('agent 开的标签成为这个对话的当前标签，但侧栏不展开、webview 仍移出视口', async () => {
    const f = await setup(), { target, frame } = await f.open()
    expect(f.state().active.get('a')).toBe(target.tabId)
    expect(f.state().panels.has('a')).toBe(false)
    expect(f.inViewport(frame)).toBe(false)
  })
  it('agent 标签没显示在右栏时，里面弹出的新页不展开侧栏，也不切过去（照 Codex）', async () => {
    const f = await setup(), { target } = await f.open()
    f.event({ type: 'open-url', guestWebContentsId: target.webContentsId, url: 'https://popup.test/', activate: true })
    const popup = [...f.state().tabs.values()].at(-1)!
    expect(popup).toMatchObject({ url: 'https://popup.test/', openedBy: 'agent', turnId: 'a:1' })
    expect(f.state().active.get('a')).toBe(target.tabId)
    expect(f.state().active.get('a')).not.toBe(popup.id)
    expect(f.state().panels.has('a')).toBe(false)
  })
  it('只截图、读页面也算操控：操作已有的用户标签就出卡片，侧栏同样不展开', async () => {
    const f = await setup(), tab = f.runtime.openUserTab('a', 'https://user.test/')!
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    f.runtime.showPanel('a', false)
    const view = f.watch('a'), backends = await f.context('a', 1)
    expect(view.cards()).toEqual([])
    expect(await backends.builtin.resolveTab(tab.id)).toMatchObject({ status: 'ok' })
    expect(view.cards().map(card => card.id)).toEqual([tab.id])
    expect(f.state().panels.has('a')).toBe(false)
  })
})

describe('场景：用户自己在侧栏里开标签浏览，没有 agent 操控', () => {
  it('agent 开的标签不展开侧栏；用户在标签条上选它、或自己开标签，照旧展开侧栏', async () => {
    const f = await setup(), { target } = await f.open()
    expect(f.state().panels.has('a')).toBe(false)
    f.runtime.select(target.tabId)
    expect(f.state().panels.has('a')).toBe(true); expect(f.state().active.get('a')).toBe(target.tabId)
    f.runtime.showPanel('a', false)
    const tab = f.runtime.openUserTab('a', 'https://user.test/')!
    expect(f.state().panels.has('a')).toBe(true); expect(f.state().active.get('a')).toBe(tab.id)
  })
  it('没有 agent 操控就没有卡片', async () => {
    const f = await setup(), view = f.watch('a'), tab = f.runtime.openUserTab('a', 'https://user.test/')!
    const frame = [...f.layer.querySelectorAll('webview')].at(-1)!; f.ready(frame)
    frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://user.test/next' }))
    f.runtime.navigate(tab.id, 'https://user.test/typed')
    expect(view.cards()).toEqual([])
  })
})

describe('卡片：每个被 agent 在本轮操作过的标签一张', () => {
  it('订阅时先同步推一次当前整组；只推这个会话的卡片；取消订阅后不再推', async () => {
    const f = await setup(), other = f.watch('b')
    expect(other.listener).toHaveBeenCalledTimes(1); expect(other.cards()).toEqual([])
    const { target } = await f.open('a')
    const later = f.watch('a')
    expect(later.listener).toHaveBeenCalledTimes(1)
    expect(later.cards().map(card => card.id)).toEqual([target.tabId])
    expect(other.listener.mock.calls.every(([cards]) => cards.length === 0)).toBe(true)
    later.stop()
    const calls = later.listener.mock.calls.length
    await f.open('a')
    expect(later.listener.mock.calls.length).toBe(calls)
  })
  it('id 用标签 id，label 是网址的域名，icon 是标签的 favicon；字段变化时整组再推一次、id 不变', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.open()
    frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://proof.test/page?x=1' }))
    frame.dispatchEvent(Object.assign(new Event('page-favicon-updated'), { favicons: ['https://proof.test/favicon.ico'] }))
    expect(view.card(target.tabId)).toMatchObject({ id: target.tabId, label: 'proof.test', icon: 'https://proof.test/favicon.ico', done: false, cursor: null })
    frame.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://www.other.test/' }))
    expect(view.card(target.tabId)).toMatchObject({ id: target.tabId, label: 'www.other.test' })
  })
  it('activeAt 是最近一次被操作的时刻：两个标签先后操作，后操作的更大', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(1_000)
    const f = await setup(), view = f.watch('a'), first = await f.open()
    expect(view.card(first.target.tabId)?.activeAt).toBe(1_000)
    vi.setSystemTime(2_000)
    const pending = first.backends.builtin.openTab()
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const second = await pending
    vi.setSystemTime(3_000)
    await first.backends.builtin.resolveTab(first.target.tabId)
    expect(view.cards()).toHaveLength(2)
    expect(view.card(first.target.tabId)?.activeAt).toBe(3_000)
    expect(view.card(second!.tabId)?.activeAt).toBe(2_000)
  })
  it('宽高比是 webview 当前落点的宽高比', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.open()
    const { width, height } = f.size(frame)
    expect(view.card(target.tabId)?.aspect).toBeCloseTo(width / height, 5)
  })
  it('无人值守的轮次（本轮由定时任务发起）操作的标签不出卡片；之后有人看着的一轮照常出', async () => {
    const f = await setup({ unattended: (_sessionId, turnId) => turnId === 'a:1' })
    const view = f.watch('a'), { target } = await f.open('a', 1)
    expect(view.cards()).toEqual([])
    const next = await f.context('a', 2)
    await next.builtin.resolveTab(target.tabId)
    expect(view.cards().map(card => card.id)).toEqual([target.tabId])
  })
})

describe('场景：本轮结束', () => {
  it('卡片立刻退场、不标 done（照 Codex），标签还在；下一轮再操作，卡片以同一个 id 回来、是进行中', async () => {
    const f = await setup(), view = f.watch('a'), target = await userTabUsed(f)
    f.event({ type: 'agent-pointer', guestWebContentsId: target.webContentsId, x: 10, y: 10, phase: 'move' })
    expect(view.card(target.tabId)).toMatchObject({ id: target.tabId, done: false })
    f.executor.finishTurn('a', 'a:1', true)
    expect(view.cards()).toEqual([])
    expect(f.state().tabs.has(target.tabId)).toBe(true)
    const next = await f.context('a', 2)
    await next.builtin.resolveTab(target.tabId)
    expect(view.card(target.tabId)).toMatchObject({ id: target.tabId, done: false })
  })
  it('reset（宿主重新连上，按这一轮结束处理）同样让卡片退场，标签不关', async () => {
    const f = await setup(), view = f.watch('a'), { target } = await f.open()
    f.executor.reset()
    expect(view.cards()).toEqual([])
    expect(f.state().tabs.has(target.tabId)).toBe(true)
  })
  it('agent 关掉自己开的标签：卡片消失', async () => {
    const f = await setup(), view = f.watch('a'), { target, backends } = await f.open()
    expect(backends.builtin.closeTab(target.tabId)).toBe('closed')
    expect(view.cards()).toEqual([])
  })
})

describe('场景：虚拟光标画在画面上', () => {
  it('agent-pointer 的 Guest 视口像素换成 0～1 的比例；点击一次 pulse 加 1，移动不加', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.open()
    const { width, height } = f.size(frame)
    f.event({ type: 'agent-pointer', guestWebContentsId: target.webContentsId, x: width / 4, y: height / 2, phase: 'move' })
    expect(view.card(target.tabId)?.cursor).toEqual({ x: 0.25, y: 0.5, pulse: 0 })
    f.event({ type: 'agent-pointer', guestWebContentsId: target.webContentsId, x: width / 2, y: height / 4, phase: 'click' })
    expect(view.card(target.tabId)?.cursor).toEqual({ x: 0.5, y: 0.25, pulse: 1 })
    f.event({ type: 'agent-pointer', guestWebContentsId: target.webContentsId, x: width / 2, y: height / 4, phase: 'click' })
    f.event({ type: 'agent-pointer', guestWebContentsId: target.webContentsId, x: width, y: height, phase: 'move' })
    expect(view.card(target.tabId)?.cursor).toEqual({ x: 1, y: 1, pulse: 2 })
  })
  it('越出视口的坐标夹进 0～1', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.open()
    const { width, height } = f.size(frame)
    f.event({ type: 'agent-pointer', guestWebContentsId: target.webContentsId, x: -40, y: height * 3, phase: 'move' })
    expect(view.card(target.tabId)?.cursor).toMatchObject({ x: 0, y: 1 })
    f.event({ type: 'agent-pointer', guestWebContentsId: target.webContentsId, x: width * 2, y: -1, phase: 'move' })
    expect(view.card(target.tabId)?.cursor).toMatchObject({ x: 1, y: 0 })
  })
  it('轮末之后晚到的指针不让卡片回来', async () => {
    const f = await setup(), view = f.watch('a'), target = await userTabUsed(f)
    f.executor.finishTurn('a', 'a:1', true)
    f.event({ type: 'agent-pointer', guestWebContentsId: target.webContentsId, x: 5, y: 5, phase: 'click' })
    expect(view.cards()).toEqual([])
  })
})

describe('场景：点画中画的画面', () => {
  it('focus 等同在标签条上选中这个标签：侧栏展开并显示它，它随之算「正显示在窗口里」（这张卡片被压掉）', async () => {
    const f = await setup(), view = f.watch('a'), first = await f.open(), pending = first.backends.builtin.openTab()
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const second = await pending
    expect(f.state().panels.has('a')).toBe(false)
    view.card(first.target.tabId)!.focus()
    expect(f.state().panels.has('a')).toBe(true)
    expect(f.state().active.get('a')).toBe(first.target.tabId)
    expect(f.state().active.get('a')).not.toBe(second!.tabId)
    expect([...f.runtime.viewSource.shownTabs()]).toEqual([first.target.tabId])
  })
})

describe('场景：侧栏正展开、显示着被控标签（按标签判断被压掉）', () => {
  it('侧栏显示这个标签时 shownTabs 含它，收起后不含；变化时发出通知', async () => {
    const f = await setup(), changed = vi.fn(), { target } = await f.open()
    cleanup.push(f.runtime.viewSource.onShownChange(changed))
    expect(f.runtime.viewSource.shownTabs().size).toBe(0)
    f.runtime.select(target.tabId)
    expect([...f.runtime.viewSource.shownTabs()]).toEqual([target.tabId])
    expect(changed).toHaveBeenCalled()
    changed.mockClear()
    f.runtime.showPanel('a', false)
    expect(f.runtime.viewSource.shownTabs().size).toBe(0)
    expect(changed).toHaveBeenCalled()
  })
  it('场景：侧栏显示着同一对话的另一个标签，agent 在操作没显示的那个——只含显示着的那个，不含被控标签', async () => {
    const f = await setup(), view = f.watch('a'), { target, backends } = await f.open()
    const user = f.runtime.openUserTab('a', 'https://user.test/')!
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    expect(f.state().active.get('a')).toBe(user.id)
    await backends.builtin.resolveTab(target.tabId)
    expect(f.state().active.get('a')).toBe(user.id)
    expect([...f.runtime.viewSource.shownTabs()]).toEqual([user.id])
    expect(view.cards().map(card => card.id)).toEqual([target.tabId])
  })
  it('切到别的标签后，原来的标签不再算显示着', async () => {
    const f = await setup(), first = await f.open(), pending = first.backends.builtin.openTab()
    f.ready([...f.layer.querySelectorAll('webview')].at(-1)!)
    const second = await pending
    f.runtime.select(first.target.tabId)
    f.runtime.select(second!.tabId)
    expect([...f.runtime.viewSource.shownTabs()]).toEqual([second!.tabId])
  })
  it('判据是落点与视口有交集：宿主整块移出窗口（进设置页）时不含', async () => {
    const f = await setup(), { target } = await f.open()
    f.runtime.select(target.tabId)
    f.host.getBoundingClientRect = () => ({ left: -2048, top: 100, width: 500, height: 400, right: -1548, bottom: 500, x: -2048, y: 100, toJSON() {} })
    f.runtime.syncGeometry()
    expect(f.runtime.viewSource.shownTabs().size).toBe(0)
  })
  it('切到别的对话后，原对话的标签不再算显示着', async () => {
    const f = await setup(), { target } = await f.open()
    f.runtime.select(target.tabId)
    f.select('b')
    expect(f.runtime.viewSource.shownTabs().has(target.tabId)).toBe(false)
  })
  // 有标签显示着的对话，它的全部标签都该压掉；别的对话不算。
  it('该压掉的是显示着标签的那个对话的全部标签；网页在后台新开标签、不切过去时也压掉它，并发出通知', async () => {
    const f = await setup(), changed = vi.fn(), { target } = await f.open('a'), other = await f.open('b')
    cleanup.push(f.runtime.viewSource.onShownChange(changed))
    expect(f.runtime.viewSource.suppressedTabs().size).toBe(0)
    f.runtime.select(target.tabId)
    expect([...f.runtime.viewSource.suppressedTabs()]).toEqual([target.tabId])
    changed.mockClear()
    f.event({ type: 'open-url', guestWebContentsId: target.webContentsId, url: 'https://background.test/', activate: false })
    const background = [...f.state().tabs.values()].at(-1)!
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    expect(background.url).toBe('https://background.test/')
    expect(f.state().active.get('a')).toBe(target.tabId)
    expect([...f.runtime.viewSource.shownTabs()]).toEqual([target.tabId])
    expect([...f.runtime.viewSource.suppressedTabs()].sort()).toEqual([target.tabId, background.id].sort())
    expect(f.runtime.viewSource.suppressedTabs().has(other.target.tabId)).toBe(false)
    expect(changed).toHaveBeenCalled()
  })
  it('取消通知订阅后不再收到', async () => {
    const f = await setup(), changed = vi.fn(), { target } = await f.open()
    f.runtime.viewSource.onShownChange(changed)()
    f.runtime.select(target.tabId)
    expect(changed).not.toHaveBeenCalled()
  })
})

describe('场景：会话被接替（换成新的会话 id）', () => {
  it('卡片跟到新会话：新会话的订阅收到同一张卡片，旧会话的订阅变空', async () => {
    const f = await setup(), before = f.watch('a'), after = f.watch('b'), { target } = await f.open('a')
    expect(before.cards().map(card => card.id)).toEqual([target.tabId])
    f.runtime.moveSession('a', 'b')
    expect(before.cards()).toEqual([])
    expect(after.cards().map(card => card.id)).toEqual([target.tabId])
  })
  it('原来那一轮的控制随接替断开：迁过去的卡片 done 为 true、光标为 null（画中画据此开始 30 秒退场）', async () => {
    const f = await setup(), before = f.watch('a'), after = f.watch('b'), { target } = await f.open('a')
    f.event({ type: 'agent-pointer', guestWebContentsId: target.webContentsId, x: 10, y: 10, phase: 'move' })
    expect(before.card(target.tabId)).toMatchObject({ done: false })
    f.runtime.moveSession('a', 'b')
    expect(f.state().tabs.get(target.tabId)?.turnId).toBeUndefined()
    expect(after.card(target.tabId)).toMatchObject({ id: target.tabId, done: true, cursor: null })
  })
})

describe('场景：取流中网页进程崩溃，标签自动重建（generation 加 1）', () => {
  it('重建期间这一路交 null（没画面）；按新的句柄重新取流，新画面出了第一帧再交出；旧流释放，新流挂进同一个容器，新 webview 也留在视口内', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage(), pip = document.createElement('div')
    const stop = f.mount(view.card(target.tabId)!, pip)
    await flush()
    expect(f.openStream).toHaveBeenLastCalledWith(target.webContentsId)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    frame.dispatchEvent(new Event('render-process-gone'))
    // 重建期间：卡片算没画面。
    expect(f.showing(pip)).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 200))
    const next = f.layer.querySelector('webview')!
    expect(next).not.toBe(frame)
    expect(f.state().tabs.get(target.tabId)?.generation).toBe(1)
    expect(f.showing(pip)).toBe(false)
    const id = f.ready(next)
    next.dispatchEvent(new Event('did-finish-load'))
    await flush()
    expect(id).not.toBe(target.webContentsId)
    expect(f.openStream).toHaveBeenLastCalledWith(id)
    // 按新句柄拿到新画面、出了第一帧后恢复。
    expect(f.showing(pip), '新画面还没出第一帧').toBe(false)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    expect(f.streams[0]!.track.stop).toHaveBeenCalled()
    const video = pip.querySelector('video') as (HTMLVideoElement & { srcObject?: unknown }) | null
    expect(video?.srcObject).toBe(f.streams.at(-1)!.stream)
    expect(view.card(target.tabId)).toBeDefined()
    expect(f.inViewport(next)).toBe(true); expect(f.guestBox(next).style.opacity).toBe('0')
    stop()
    expect(f.inViewport(next)).toBe(false)
    expect(f.streams.at(-1)!.track.stop).toHaveBeenCalled()
  })
})

describe('取流：mount 让被控标签按截图的 armed 办法留在视口内，把视频挂进画中画的容器', () => {
  it('取流期间留在视口内、透明度 0、不接鼠标；视频挂进容器；停止后退回移出视口并释放流', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage(), pip = document.createElement('div')
    const stop = f.mount(view.card(target.tabId)!, pip)
    await flush()
    expect(f.inViewport(frame)).toBe(true)
    expect(f.guestBox(frame).style.opacity).toBe('0')
    expect(frame.style.pointerEvents).toBe('none')
    expect(f.openStream).toHaveBeenCalledWith(target.webContentsId)
    const video = pip.querySelector('video') as (HTMLVideoElement & { srcObject?: unknown }) | null
    expect(video?.srcObject).toBe(f.streams[0]!.stream)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    const { width, height } = f.size(frame)
    expect(view.card(target.tabId)?.aspect).toBeCloseTo(width / height, 5)
    stop()
    expect(f.inViewport(frame)).toBe(false)
    expect(f.guestBox(frame).style.opacity).toBe('1')
    expect(pip.querySelector('video')).toBeNull()
    expect(f.streams[0]!.track.stop).toHaveBeenCalled()
  })
  it('卡片已是完成态时再挂上（会话被接替后、完成效果期间切回这个对话）：照样取流，出了第一帧就交出画面，画中画据此换下留着的那一帧', async () => {
    const f = await setup(), view = f.watch('b'), { target } = await f.openPage(), pip = document.createElement('div')
    // 轮末卡片直接退场、不打对勾（见「场景：本轮结束」），完成态只在会话被接替时出现
    f.runtime.moveSession('a', 'b')
    expect(view.card(target.tabId)?.done, '前提：卡片已是完成态').toBe(true)
    f.mount(view.card(target.tabId)!, pip); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(1)
    expect(f.showing(pip), '第一帧之前不交').toBe(false)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
  })
  it('取流与截图的 armed 同时存在：先停取流不撤截图的落点', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame, backends } = await f.openPage(), capture = deferred<void>()
    const stop = f.mount(view.card(target.tabId)!); await flush()
    const running = backends.builtin.withTabArmedForCapture(target.tabId, () => capture.promise)
    stop()
    expect(f.inViewport(frame)).toBe(true); expect(f.guestBox(frame).style.opacity).toBe('0')
    capture.resolve(); await running
    expect(f.inViewport(frame)).toBe(false)
  })
  it('取流与截图的 armed 同时存在：截图先结束不撤取流的落点', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame, backends } = await f.openPage(), capture = deferred<void>()
    const running = backends.builtin.withTabArmedForCapture(target.tabId, () => capture.promise)
    const stop = f.mount(view.card(target.tabId)!); await flush()
    capture.resolve(); await running
    expect(f.inViewport(frame)).toBe(true); expect(f.guestBox(frame).style.opacity).toBe('0')
    stop()
    expect(f.inViewport(frame)).toBe(false)
  })
  it('重复 mount 各自独立：停掉一路不撤另一路的落点；重复停止不报错、不改落点', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage()
    const card = view.card(target.tabId)!, first = f.mount(card), second = f.mount(card)
    await flush()
    first()
    expect(f.inViewport(frame)).toBe(true)
    first()
    expect(f.inViewport(frame)).toBe(true)
    second()
    expect(f.inViewport(frame)).toBe(false)
    expect(() => { first(); second() }).not.toThrow()
    expect(f.inViewport(frame)).toBe(false)
    expect(f.streams.every(item => item.track.stop.mock.calls.length >= 1)).toBe(true)
  })
  it('停止后才拿到的流立即释放，不挂进容器', async () => {
    const f = await setup(), view = f.watch('a'), { target } = await f.openPage(), pending = deferred<MediaStream | null>(), late = fakeStream(), pip = document.createElement('div')
    f.openStream.mockReturnValueOnce(pending.promise)
    const stop = f.mount(view.card(target.tabId)!, pip)
    await vi.waitFor(() => expect(f.openStream).toHaveBeenCalled())
    stop()
    pending.resolve(late.stream); await flush()
    expect(late.track.stop).toHaveBeenCalled()
    expect(pip.querySelector('video')).toBeNull()
  })
})

describe('补充：取流失败时卡片算没画面，不报错，不影响模型这一轮', () => {
  it('拿不到流（画面源 id 为空等），立刻重取也拿不到：没有画面，mount 不抛错', async () => {
    const f = await setup(), view = f.watch('a'), { target } = await f.openPage(), pip = document.createElement('div')
    // 取流失败先立刻重取一次，再失败才卡片算没画面，所以要连着两次都拿不到。
    f.openStream.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    expect(() => f.mount(view.card(target.tabId)!, pip)).not.toThrow()
    await flush()
    expect(f.openStream).toHaveBeenCalledTimes(2)
    expect(f.showing(pip)).toBe(false)
    expect(pip.querySelector('video')).toBeNull()
  })
  it('取流服务拒绝，立刻重取也被拒：同样没有画面，不留未处理的拒绝', async () => {
    const f = await setup(), view = f.watch('a'), { target } = await f.openPage(), rejected = vi.fn(), pip = document.createElement('div')
    process.on('unhandledRejection', rejected); cleanup.push(() => { process.off('unhandledRejection', rejected) })
    f.openStream.mockRejectedValueOnce(new Error('getUserMedia failed')).mockRejectedValueOnce(new Error('getUserMedia failed'))
    f.mount(view.card(target.tabId)!, pip)
    await flush(); await new Promise(resolve => setTimeout(resolve, 0))
    expect(f.openStream).toHaveBeenCalledTimes(2)
    expect(f.showing(pip)).toBe(false)
    expect(rejected).not.toHaveBeenCalled()
  })
  it('没有取流服务时没有画面', async () => {
    const f = await setup(), view = f.watch('a'), { target } = await f.openPage(), pip = document.createElement('div')
    delete (f.services.guest as { openStream?: unknown }).openStream
    f.mount(view.card(target.tabId)!, pip); await flush()
    expect(f.showing(pip)).toBe(false)
  })
  it('取流失败不影响这一轮的工具调用：之后的操作照常执行', async () => {
    const f = await setup(), view = f.watch('a'), { target, backends } = await f.openPage()
    f.openStream.mockResolvedValueOnce(null)
    f.mount(view.card(target.tabId)!); await flush()
    expect(await backends.builtin.resolveTab(target.tabId)).toMatchObject({ status: 'ok' })
    await backends.builtin.invoke({} as never, { tabId: target.tabId, webContentsId: target.webContentsId })
    expect(f.services.execution.invoke).toHaveBeenCalled()
  })
  it('重新挂上、出了第一帧后交出画面', async () => {
    const f = await setup(), view = f.watch('a'), { target } = await f.openPage(), failed = document.createElement('div')
    f.openStream.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const stop = f.mount(view.card(target.tabId)!, failed); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(2)
    expect(f.showing(failed)).toBe(false)
    stop()
    const pip = document.createElement('div')
    f.mount(view.card(target.tabId)!, pip); await flush()
    paint(pip)
    expect(f.showing(pip)).toBe(true)
  })
})

describe('边界：标签在取流中被关闭', () => {
  it('卡片消失，流释放，视频撤下；之后调用停止函数不报错', async () => {
    const f = await setup(), view = f.watch('a'), { target, backends } = await f.openPage(), pip = document.createElement('div')
    const stop = f.mount(view.card(target.tabId)!, pip); await flush()
    expect(pip.querySelector('video')).not.toBeNull()
    expect(backends.builtin.closeTab(target.tabId)).toBe('closed')
    expect(view.cards()).toEqual([])
    expect(f.streams[0]!.track.stop).toHaveBeenCalled()
    expect(pip.querySelector('video')).toBeNull()
    expect(() => stop()).not.toThrow()
  })
  it('应用销毁时释放所有流', async () => {
    const f = await setup(), view = f.watch('a'), { target } = await f.openPage()
    f.mount(view.card(target.tabId)!); await flush()
    f.runtime.dispose()
    expect(f.streams[0]!.track.stop).toHaveBeenCalled()
  })
})

describe('取流失败后，网页加载完成时重试一次', () => {
  // 这组的次数：每一轮（画中画第一次出现、每次页面加载完成）失败了都先立刻重取一次，
  // 重取再失败才卡片算没画面、等下一次加载。所以「一轮失败」要连着两次都拿不到。
  const loaded = (frame: Element) => frame.dispatchEvent(new Event('did-finish-load'))
  it('失败后网页加载完成：按当前句柄重试一次，拿到画面、出了第一帧后交出，视频挂进容器', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage(), pip = document.createElement('div')
    f.openStream.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    f.mount(view.card(target.tabId)!, pip); await flush()
    expect(f.openStream, '第一轮：取一次加立刻重取一次').toHaveBeenCalledTimes(2)
    expect(f.showing(pip)).toBe(false)
    loaded(frame); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(3)
    expect(f.openStream).toHaveBeenLastCalledWith(target.webContentsId)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    expect((pip.querySelector('video') as (HTMLVideoElement & { srcObject?: unknown }) | null)?.srcObject).toBe(f.streams.at(-1)!.stream)
  })
  it('每一轮最多立刻重取一次：加载完成后取一次、立刻重取一次都失败就停下，等下一次加载完成再试', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage()
    f.openStream.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const pip = document.createElement('div')
    f.mount(view.card(target.tabId)!, pip); await flush()
    expect(f.openStream, '第一轮 2 次').toHaveBeenCalledTimes(2)
    loaded(frame); await flush(); await new Promise(resolve => setTimeout(resolve, 50)); await flush()
    expect(f.openStream, '加载完成后这一轮又是 2 次，之后停下').toHaveBeenCalledTimes(4)
    expect(f.showing(pip)).toBe(false)
    loaded(frame); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(5)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
  })
  it('取流正常时加载完成不重新取流（只有失败后才重试）', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage(), pip = document.createElement('div')
    f.mount(view.card(target.tabId)!, pip); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(1)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    loaded(frame); await flush(); loaded(frame); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(1)
    expect(f.showing(pip)).toBe(true)
  })
  it('停止取流之后不再重试', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage(), pip = document.createElement('div')
    f.openStream.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const stop = f.mount(view.card(target.tabId)!, pip); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(2)
    expect(f.showing(pip)).toBe(false)
    stop()
    loaded(frame); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(2)
  })
})

describe('取流中途流结束了', () => {
  /** 能派发 ended 事件的视频轨道：Chromium 在网页导航、Guest 换进程等情况下会自己结束取流的轨道。 */
  function endingStream() {
    const track = Object.assign(new EventTarget(), { kind: 'video', stop: vi.fn() })
    return { track, stream: { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream }
  }
  // 画面中途断了也算一种失败，先立刻重取一次（用这一轮的额度），再失败才卡片算没画面。
  it('流中途结束：立刻重取一次，重取的这一路出了第一帧就恢复画面（旧流释放，容器里只有新的一路）', async () => {
    const f = await setup(), view = f.watch('a'), { target } = await f.openPage(), pip = document.createElement('div'), first = endingStream()
    f.openStream.mockResolvedValueOnce(first.stream)
    f.mount(view.card(target.tabId)!, pip); await flush()
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    first.track.dispatchEvent(new Event('ended')); await flush()
    expect(f.openStream, '立刻重取一次').toHaveBeenCalledTimes(2)
    expect(f.showing(pip), '重取的这一路还没出第一帧：算没画面').toBe(false)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    expect(pip.querySelectorAll('video')).toHaveLength(1)
    expect((pip.querySelector('video') as (HTMLVideoElement & { srcObject?: unknown }) | null)?.srcObject).toBe(f.streams.at(-1)!.stream)
  })
  it('流中途结束，立刻重取也失败：卡片算没画面、视频撤下；页面加载完成后再取，拿到画面后恢复', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage(), pip = document.createElement('div'), first = endingStream()
    f.openStream.mockResolvedValueOnce(first.stream).mockResolvedValueOnce(null)
    f.mount(view.card(target.tabId)!, pip); await flush()
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    expect(pip.querySelector('video')).not.toBeNull()
    first.track.dispatchEvent(new Event('ended')); await flush()
    await new Promise(resolve => setTimeout(resolve, 50)); await flush()
    expect(f.openStream, '立刻重取了一次，之后不再接着重取').toHaveBeenCalledTimes(2)
    expect(f.showing(pip)).toBe(false)
    expect(pip.querySelector('video')).toBeNull()
    frame.dispatchEvent(new Event('did-finish-load')); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(3)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    expect((pip.querySelector('video') as (HTMLVideoElement & { srcObject?: unknown }) | null)?.srcObject).toBe(f.streams.at(-1)!.stream)
  })
  it('这一轮的立刻重取已经用掉（第一次取流失败、重取拿到画面），之后画面中途断了：不再立刻重取，卡片算没画面，等页面加载', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage(), pip = document.createElement('div'), second = endingStream()
    f.openStream.mockResolvedValueOnce(null).mockResolvedValueOnce(second.stream)
    f.mount(view.card(target.tabId)!, pip); await flush()
    expect(f.openStream, '前提：第一次失败、立刻重取拿到画面').toHaveBeenCalledTimes(2)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    second.track.dispatchEvent(new Event('ended')); await flush()
    await new Promise(resolve => setTimeout(resolve, 50)); await flush()
    expect(f.openStream, '这一轮的额度已经用掉').toHaveBeenCalledTimes(2)
    expect(f.showing(pip)).toBe(false)
    frame.dispatchEvent(new Event('did-finish-load')); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(3)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
  })
  it('自己停止取流后轨道再报 ended：不算失败，不重试', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage(), first = endingStream()
    f.openStream.mockResolvedValueOnce(first.stream)
    const stop = f.mount(view.card(target.tabId)!); await flush()
    stop()
    first.track.dispatchEvent(new Event('ended')); await flush()
    frame.dispatchEvent(new Event('did-finish-load')); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(1)
  })
})

describe('取流请求还没回来，被控页就加载完了，随后这次取流失败（竞态）', () => {
  const loaded = (frame: Element) => frame.dispatchEvent(new Event('did-finish-load'))
  it.each([
    ['取流返回空（画面源 id 为空、getUserMedia 失败）', 'null'],
    ['取流服务拒绝', 'reject'],
  ] as const)('%s：再取一次，不停在没画面；拿到画面后恢复', async (_label, failure) => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage(), pip = document.createElement('div')
    const inFlight = deferred<MediaStream | null>()
    f.openStream.mockReturnValueOnce(inFlight.promise)
    f.mount(view.card(target.tabId)!, pip); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(1)
    // 取流请求还在路上：被控页这时加载完了。
    loaded(frame); await flush()
    // 随后这次取流失败。
    if (failure === 'null') inFlight.resolve(null); else inFlight.reject(new Error('getUserMedia failed'))
    await flush()
    expect(f.openStream, '失败之前已经有一次新的加载完成，应当再取一次').toHaveBeenCalledTimes(2)
    expect(f.openStream).toHaveBeenLastCalledWith(target.webContentsId)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    expect((pip.querySelector('video') as (HTMLVideoElement & { srcObject?: unknown }) | null)?.srcObject).toBe(f.streams.at(-1)!.stream)
  })
  /*
   * 按「重取额度按页面加载算」推：第 1 次失败时已经有一次新的加载完成，
   * 就当作那次加载的一轮重新开始——第 2 次是这一轮的第一次，它失败了这一轮还有一次立刻重取（第 3 次）。
   */
  it('新一轮的第一次也失败：这一轮还有一次立刻重取，拿到画面后恢复（一共取 3 次）', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage(), pip = document.createElement('div')
    const inFlight = deferred<MediaStream | null>()
    f.openStream.mockReturnValueOnce(inFlight.promise).mockResolvedValueOnce(null)
    f.mount(view.card(target.tabId)!, pip); await flush()
    loaded(frame); await flush()
    inFlight.resolve(null); await flush()
    await new Promise(resolve => setTimeout(resolve, 50)); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(3)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
    expect((pip.querySelector('video') as (HTMLVideoElement & { srcObject?: unknown }) | null)?.srcObject).toBe(f.streams.at(-1)!.stream)
  })
  it('新一轮的第一次与立刻重取都失败、之后没有新的加载：一共取 3 次，停在没画面；下一次加载完成再取', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage()
    const inFlight = deferred<MediaStream | null>()
    f.openStream.mockReturnValueOnce(inFlight.promise).mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const pip = document.createElement('div')
    f.mount(view.card(target.tabId)!, pip); await flush()
    loaded(frame); await flush()
    inFlight.resolve(null); await flush()
    await new Promise(resolve => setTimeout(resolve, 50)); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(3)
    expect(f.showing(pip)).toBe(false)
    loaded(frame); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(4)
    paint(pip)
    expect(f.showing(pip)).toBe(true)
  })
  it('对照：取流失败后被控页没有再加载——同一次加载内不反复重试（标签刷新、图标更新、落点同步都不触发重取）', async () => {
    const f = await setup(), view = f.watch('a'), { target, frame } = await f.openPage(), pip = document.createElement('div')
    // 这一轮取一次、立刻重取一次都失败，之后的刷新都不该再取。
    f.openStream.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    f.mount(view.card(target.tabId)!, pip); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(2)
    expect(f.showing(pip)).toBe(false)
    // 这些都会让画面源重新整理状态，但都不是新的页面加载。
    frame.dispatchEvent(Object.assign(new Event('page-favicon-updated'), { favicons: ['https://proof.test/favicon.ico'] }))
    frame.dispatchEvent(Object.assign(new Event('page-title-updated'), { title: 'Proof' }))
    f.event({ type: 'agent-pointer', guestWebContentsId: target.webContentsId, x: 10, y: 10, phase: 'move' })
    f.runtime.syncGeometry()
    await flush(); await new Promise(resolve => setTimeout(resolve, 50)); await flush()
    expect(f.openStream).toHaveBeenCalledTimes(2)
    expect(f.showing(pip)).toBe(false)
  })
})

describe('拿到画面后视频没开始播放，以及第一帧超时的兜底', () => {
  // jsdom 没有实现 HTMLMediaElement.play：替身记下每次调用，按需返回成功或拒绝。
  // 「第一帧」：readyState 置为 2（HAVE_CURRENT_DATA）并派发 loadeddata。
  let plays: HTMLVideoElement[] = []
  const reject = new Set<number>()
  /** 按画面判断的播放被拒：挂着这些流的视频调 play 就被拒，不管是第几次播放（实现放掉一路时会不会先建视频、先播放，测试不管）。 */
  const rejectStreams = new Set<MediaStream>()
  function stubPlay() {
    plays = []; reject.clear(); rejectStreams.clear()
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      const index = plays.push(this as HTMLVideoElement) - 1
      const source = (this as HTMLMediaElement & { srcObject?: MediaStream | null }).srcObject
      return reject.has(index) || (!!source && rejectStreams.has(source)) ? Promise.reject(new DOMException('play() was rejected', 'NotAllowedError')) : Promise.resolve()
    })
  }
  const firstFrame = (video: HTMLVideoElement) => { Object.defineProperty(video, 'readyState', { configurable: true, get: () => 2 }); video.dispatchEvent(new Event('loadeddata')) }
  const videoIn = (pip: HTMLElement) => pip.querySelector('video') as (HTMLVideoElement & { srcObject?: unknown }) | null
  const warns = () => vi.mocked(logger.warn).mock.calls.length
  /**
   * rejectPlays：第几次播放（从 0 数）被拒，必须在挂上之前设好，否则实现一挂上就播放、标晚了测不到。
   * results：第几次取流（从 0 数）的结果，'ok' 拿到画面、null 返回空、'reject' 取流服务拒绝；没列到的都是 'ok'。
   * 只有拿到画面的那几次会记进 streams，所以 streams 的下标不等于取流的次序。
   * prepare：挂上之前再对取流替身做的设定（如 mockReturnValueOnce 一个还没回来的请求）；Once 系列优先于 results，也不计入 results 的次序。
   */
  async function start(options: { rejectPlays?: number[]; results?: ('ok' | null | 'reject')[]; prepare?: (f: Awaited<ReturnType<typeof setup>>) => void } = {}) {
    stubPlay()
    for (const index of options.rejectPlays ?? []) reject.add(index)
    const f = await setup(), view = f.watch('a'), opened = await f.openPage(), pip = document.createElement('div')
    const results = options.results ?? [], original = f.openStream.getMockImplementation()!
    let call = 0
    f.openStream.mockImplementation(async (id: number) => {
      // 不能写 `results[call] ?? 'ok'`：?? 会把 null（取流返回空）也换成 'ok'。
      const result = call < results.length ? results[call] : 'ok'
      call++
      if (result === null) return null
      if (result === 'reject') throw new Error('getUserMedia failed')
      return original(id)
    })
    options.prepare?.(f)
    vi.useFakeTimers()
    vi.mocked(logger.warn).mockClear()
    const stop = f.mount(view.card(opened.target.tabId)!, pip)
    await vi.advanceTimersByTimeAsync(0)
    return { ...f, view, ...opened, pip, stop, card: () => view.card(opened.target.tabId)!, showing: (container: HTMLElement = pip) => f.showing(container) }
  }

  it('场景：拿到画面，但视频没有自动开始播放——画中画主动让它播放，之后显示画面', async () => {
    const t = await start()
    const video = videoIn(t.pip)
    expect(video, '前提：拿到画面后视频挂进了容器').not.toBeNull()
    expect(plays, '挂上视频后主动调一次播放').toContain(video)
    firstFrame(video!); await vi.advanceTimersByTimeAsync(0)
    expect(t.showing()).toBe(true)
    expect(t.openStream).toHaveBeenCalledTimes(1)
  })

  it('场景：主动播放被拒绝——记警告；立刻重取一次；重取后正常播放就显示画面', async () => {
    const t = await start({ rejectPlays: [0] })
    await vi.advanceTimersByTimeAsync(0)
    expect(warns(), '播放被拒要记警告').toBeGreaterThan(0)
    expect(t.openStream, '立刻重取一次').toHaveBeenCalledTimes(2)
    expect(t.streams[0]!.track.stop, '旧的那路流释放').toHaveBeenCalled()
    const video = videoIn(t.pip)
    expect(video?.srcObject).toBe(t.streams[1]!.stream)
    expect(t.pip.querySelectorAll('video')).toHaveLength(1)
    expect(plays.at(-1)).toBe(video)
    firstFrame(video!); await vi.advanceTimersByTimeAsync(0)
    expect(t.showing()).toBe(true)
  })

  it('场景：拿到画面后 5 秒还没有第一帧——记警告；立刻重取一次；重取后按时出帧就显示画面', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(4999)
    expect(t.openStream, '5 秒之前不重取').toHaveBeenCalledTimes(1)
    expect(warns()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(warns(), '5 秒没有第一帧要记警告').toBeGreaterThan(0)
    expect(t.openStream, '立刻重取一次').toHaveBeenCalledTimes(2)
    expect(t.streams[0]!.track.stop).toHaveBeenCalled()
    const video = videoIn(t.pip)
    expect(video?.srcObject).toBe(t.streams[1]!.stream)
    await vi.advanceTimersByTimeAsync(1000)
    firstFrame(video!); await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.openStream, '重取后按时出帧：不再重取').toHaveBeenCalledTimes(2)
    expect(t.showing()).toBe(true)
  })

  describe('场景：重取的那一次也失败——卡片算没画面，不再接着重取；页面再加载完成时重取', () => {
    it('播放被拒 → 重取 → 播放又被拒', async () => {
      const t = await start({ rejectPlays: [0, 1] })
      await vi.advanceTimersByTimeAsync(0)
      expect(t.openStream).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream, '不再接着重取').toHaveBeenCalledTimes(2)
      expect(t.showing()).toBe(false)
      t.frame.dispatchEvent(new Event('did-finish-load')); await vi.advanceTimersByTimeAsync(0)
      expect(t.openStream, '页面再加载完成时重取').toHaveBeenCalledTimes(3)
    })
    it('5 秒没有第一帧 → 重取 → 又 5 秒没有第一帧', async () => {
      const t = await start()
      await vi.advanceTimersByTimeAsync(5000)
      expect(t.openStream).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(5000)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream, '不再接着重取').toHaveBeenCalledTimes(2)
      expect(t.showing()).toBe(false)
      t.frame.dispatchEvent(new Event('did-finish-load')); await vi.advanceTimersByTimeAsync(0)
      expect(t.openStream, '页面再加载完成时重取').toHaveBeenCalledTimes(3)
    })
    it('播放被拒 → 重取时取流失败（返回空）', async () => {
      const t = await start({ rejectPlays: [0], results: ['ok', null] })
      await vi.advanceTimersByTimeAsync(0)
      expect(t.openStream).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream, '不再接着重取').toHaveBeenCalledTimes(2)
      expect(t.showing()).toBe(false)
      expect(videoIn(t.pip)).toBeNull()
      t.frame.dispatchEvent(new Event('did-finish-load')); await vi.advanceTimersByTimeAsync(0)
      expect(t.openStream, '页面再加载完成时重取').toHaveBeenCalledTimes(3)
    })
  })

  it('场景：按时出了第一帧——不重取、卡片算有画面；5 秒到了也不做任何事（回归保护）', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(1000)
    firstFrame(videoIn(t.pip)!); await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.openStream).toHaveBeenCalledTimes(1)
    expect(t.showing()).toBe(true)
    expect(warns()).toBe(0)
    expect(videoIn(t.pip)?.srcObject).toBe(t.streams[0]!.stream)
  })

  describe('场景：5 秒内画中画不再需要这路画面——不重取、不记警告（回归保护）', () => {
    it('画中画停止取流（切走、收起、卡片退场时核心都会调停止函数）', async () => {
      const t = await start()
      await vi.advanceTimersByTimeAsync(2000)
      t.stop()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream).toHaveBeenCalledTimes(1)
      expect(warns()).toBe(0)
    })
    it('被控标签在这 5 秒内被关掉', async () => {
      const t = await start()
      await vi.advanceTimersByTimeAsync(2000)
      expect(t.backends.builtin.closeTab(t.target.tabId)).toBe('closed')
      await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream).toHaveBeenCalledTimes(1)
      expect(warns()).toBe(0)
    })
  })

  describe('第一帧画出来之前算没画面', () => {
    it('拿到画面、视频挂进容器，还没出第一帧：还没交出画面；出了第一帧（loadeddata）交出', async () => {
      const t = await start()
      expect(videoIn(t.pip), '前提：视频已挂进容器').not.toBeNull()
      expect(t.showing()).toBe(false)
      firstFrame(videoIn(t.pip)!); await vi.advanceTimersByTimeAsync(0)
      expect(t.showing()).toBe(true)
    })
    it('取流请求还没回来：没有画面', async () => {
      const t = await start({ prepare: f => { f.openStream.mockReturnValueOnce(deferred<MediaStream | null>().promise) } })
      expect(videoIn(t.pip)).toBeNull()
      expect(t.showing()).toBe(false)
    })
    it('loadeddata 漏掉了，5 秒到点时视频已经有当前这一帧：算出了第一帧、交出画面，不重取', async () => {
      const t = await start()
      Object.defineProperty(videoIn(t.pip)!, 'readyState', { configurable: true, get: () => 2 })
      await vi.advanceTimersByTimeAsync(5000)
      expect(t.openStream).toHaveBeenCalledTimes(1)
      expect(t.showing()).toBe(true)
    })
  })

  describe('三种失败统一处理、重取额度按页面加载算', () => {
    const reload = async (frame: Element) => { frame.dispatchEvent(new Event('did-finish-load')); await vi.advanceTimersByTimeAsync(0) }

    it.each([
      ['取流返回空', null],
      ['取流服务拒绝', 'reject'],
    ] as const)('场景：第一次取流直接失败（%s）——立刻重取一次，重取成功就显示画面', async (_label, failure) => {
      const t = await start({ results: [failure] })
      expect(t.openStream, '立刻重取一次').toHaveBeenCalledTimes(2)
      expect(warns(), '取流失败要记警告').toBeGreaterThan(0)
      const video = videoIn(t.pip)
      expect(video?.srcObject, '挂的是重取拿到的画面').toBe(t.streams[0]!.stream)
      expect(plays).toContain(video)
      await vi.advanceTimersByTimeAsync(1000)
      firstFrame(video!); await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream).toHaveBeenCalledTimes(2)
      expect(t.showing()).toBe(true)
    })

    it.each([
      ['取流返回空 → 重取又返回空', { results: [null, null] }],
      ['取流服务拒绝 → 重取又被拒', { results: ['reject', 'reject'] }],
      ['取流返回空 → 重取拿到画面但播放被拒', { results: [null], rejectPlays: [0] }],
      ['取流返回空 → 重取拿到画面但 5 秒没有第一帧', { results: [null] }],
    ] as const)('场景：重取也失败（%s）——卡片算没画面，不再重取，等页面加载', async (_label, options) => {
      const t = await start({ results: [...options.results], rejectPlays: 'rejectPlays' in options ? [...options.rejectPlays] : [] })
      // 第 4 种要等满 5 秒才算失败；其余三种此刻已经失败，多等的这 5 秒里不该再有动作。
      await vi.advanceTimersByTimeAsync(5000)
      expect(t.openStream).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream, '不再接着重取').toHaveBeenCalledTimes(2)
      expect(t.showing()).toBe(false)
      expect(videoIn(t.pip), '失败的画面撤下').toBeNull()
      await reload(t.frame)
      expect(t.openStream, '页面再加载完成时重取').toHaveBeenCalledTimes(3)
      firstFrame(videoIn(t.pip)!); await vi.advanceTimersByTimeAsync(0)
      expect(t.showing()).toBe(true)
    })

    describe('场景：页面再加载完成后，新取到的画面又失败——这一轮仍有一次立刻重取的额度', () => {
      it('新画面播放又被拒：立刻重取，重取后正常就显示画面', async () => {
        const t = await start({ rejectPlays: [0, 1, 2] })
        expect(t.openStream, '前提：第一轮取了 2 次都被拒').toHaveBeenCalledTimes(2)
        expect(t.showing()).toBe(false)
        await reload(t.frame)
        expect(t.openStream, '这一轮的第一次又被拒，立刻重取').toHaveBeenCalledTimes(4)
        const video = videoIn(t.pip)
        expect(video?.srcObject).toBe(t.streams[3]!.stream)
        firstFrame(video!); await vi.advanceTimersByTimeAsync(20_000)
        expect(t.openStream).toHaveBeenCalledTimes(4)
        expect(t.showing()).toBe(true)
      })
      it('新画面 5 秒又没有第一帧：立刻重取，重取后按时出帧就显示画面', async () => {
        const t = await start()
        await vi.advanceTimersByTimeAsync(5000); await vi.advanceTimersByTimeAsync(5000)
        expect(t.openStream, '前提：第一轮取了 2 次都没有第一帧').toHaveBeenCalledTimes(2)
        expect(t.showing()).toBe(false)
        await reload(t.frame)
        expect(t.openStream).toHaveBeenCalledTimes(3)
        await vi.advanceTimersByTimeAsync(5000)
        expect(t.openStream, '这一轮的第一次又没有第一帧，立刻重取').toHaveBeenCalledTimes(4)
        const video = videoIn(t.pip)
        expect(video?.srcObject).toBe(t.streams[3]!.stream)
        await vi.advanceTimersByTimeAsync(1000)
        firstFrame(video!); await vi.advanceTimersByTimeAsync(20_000)
        expect(t.openStream).toHaveBeenCalledTimes(4)
        expect(t.showing()).toBe(true)
      })
      it('新一轮的第一次取流直接失败：立刻重取，重取成功就显示画面', async () => {
        const t = await start({ rejectPlays: [0, 1], results: ['ok', 'ok', null] })
        expect(t.openStream, '前提：第一轮取了 2 次都被拒').toHaveBeenCalledTimes(2)
        await reload(t.frame)
        expect(t.openStream, '这一轮的第一次取流失败，立刻重取').toHaveBeenCalledTimes(4)
        const video = videoIn(t.pip)
        expect(video?.srcObject).toBe(t.streams[2]!.stream)
        firstFrame(video!); await vi.advanceTimersByTimeAsync(20_000)
        expect(t.openStream).toHaveBeenCalledTimes(4)
        expect(t.showing()).toBe(true)
      })
      it('这一轮的立刻重取也失败：卡片算没画面，不再重取，等下一次加载', async () => {
        const t = await start({ rejectPlays: [0, 1, 2, 3] })
        await reload(t.frame)
        expect(t.openStream).toHaveBeenCalledTimes(4)
        await vi.advanceTimersByTimeAsync(20_000)
        expect(t.openStream, '不再接着重取').toHaveBeenCalledTimes(4)
        expect(t.showing()).toBe(false)
        await reload(t.frame)
        expect(t.openStream).toHaveBeenCalledTimes(5)
        firstFrame(videoIn(t.pip)!); await vi.advanceTimersByTimeAsync(0)
        expect(t.showing()).toBe(true)
      })
    })

    it('对照：这一轮两次都失败后，只有图标、标题刷新、指针移动、落点同步，没有新的加载——不重取（回归保护）', async () => {
      const t = await start({ results: [null, null] })
      expect(t.openStream).toHaveBeenCalledTimes(2)
      t.frame.dispatchEvent(Object.assign(new Event('page-favicon-updated'), { favicons: ['https://proof.test/favicon.ico'] }))
      t.frame.dispatchEvent(Object.assign(new Event('page-title-updated'), { title: 'Proof' }))
      t.event({ type: 'agent-pointer', guestWebContentsId: t.target.webContentsId, x: 10, y: 10, phase: 'move' })
      t.runtime.syncGeometry()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream).toHaveBeenCalledTimes(2)
      expect(t.showing()).toBe(false)
    })
  })

  describe('画中画停掉后又重新显示（收起再展开、切走再切回）算新的一轮', () => {
    // 收起、切走时核心调停止函数，重新显示时对同一张卡片重新 mount（见 agent-view-core 的「收起」「切到别的对话」两组）。
    // 这里在画面源这一层直接模拟：停掉这一路，再给一个新容器 mount。
    const redisplay = async (t: Awaited<ReturnType<typeof start>>) => {
      t.stop()
      const pip = document.createElement('div')
      t.mount(t.card(), pip)
      await vi.advanceTimersByTimeAsync(0)
      return pip
    }

    it('这一轮已经失败、没有画面，重新显示：重新去取，成功就交出画面', async () => {
      const t = await start({ results: [null, null] })
      expect(t.openStream, '前提：这一轮取一次、立刻重取一次都失败').toHaveBeenCalledTimes(2)
      expect(t.showing()).toBe(false)
      const pip = await redisplay(t)
      expect(t.openStream, '重新显示就重新去取').toHaveBeenCalledTimes(3)
      const video = videoIn(pip)
      expect(video?.srcObject).toBe(t.streams[0]!.stream)
      firstFrame(video!); await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream).toHaveBeenCalledTimes(3)
      expect(t.showing(pip)).toBe(true)
    })

    it.each([
      ['取流返回空', { results: [null, null, null] as ('ok' | null | 'reject')[], rejectPlays: [] as number[], wait: 0 }],
      ['播放被拒', { results: [null, null], rejectPlays: [0], wait: 0 }],
      ['5 秒没有第一帧', { results: [null, null], rejectPlays: [], wait: 5000 }],
    ] as const)('重新显示后这一轮的第一次又失败（%s）：仍有一次立刻重取的额度，成功就显示画面', async (_label, options) => {
      const t = await start({ results: [...options.results], rejectPlays: [...options.rejectPlays] })
      expect(t.openStream, '前提：这一轮两次都失败').toHaveBeenCalledTimes(2)
      const pip = await redisplay(t)
      // 返回空、播放被拒是当场失败，重新显示这一刻就已经立刻重取完了；只有「5 秒没有第一帧」要等。
      if (options.wait) expect(t.openStream, '5 秒之前只取了重新显示的这一次').toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(options.wait)
      expect(t.openStream, '这一轮立刻重取').toHaveBeenCalledTimes(4)
      const video = videoIn(pip)
      expect(video?.srcObject).toBe(t.streams.at(-1)!.stream)
      firstFrame(video!); await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream).toHaveBeenCalledTimes(4)
      expect(t.showing(pip)).toBe(true)
    })

    it('重新显示后这一轮的立刻重取也失败：卡片算没画面，不再重取；页面加载完成时再取', async () => {
      const t = await start({ results: [null, null, null, null] })
      expect(t.openStream).toHaveBeenCalledTimes(2)
      const pip = await redisplay(t)
      expect(t.openStream).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream, '不再接着重取').toHaveBeenCalledTimes(4)
      expect(t.showing(pip)).toBe(false)
      t.frame.dispatchEvent(new Event('did-finish-load')); await vi.advanceTimersByTimeAsync(0)
      expect(t.openStream).toHaveBeenCalledTimes(5)
      firstFrame(videoIn(pip)!); await vi.advanceTimersByTimeAsync(0)
      expect(t.showing(pip)).toBe(true)
    })
  })

  describe('取流还在路上时页面加载完了，之后才拿到画面——放掉这一路、立刻重取，不占这一轮的额度', () => {
    // 背景：iana.org 一类站点每轮都是这样，之后拿到的画面一直不播，原来要等 5 秒第一帧超时才重取。
    // 「在路上」：第一次取流用一个还没回来的请求（deferred），页面加载完成之后再让它带着画面回来。
    const reload = async (frame: Element) => { frame.dispatchEvent(new Event('did-finish-load')); await vi.advanceTimersByTimeAsync(0) }
    /** 第一次取流挂起；later 依次是之后几次取流的结果（MediaStream 或另一个挂起的请求），没列到的走默认（拿到新画面）。 */
    async function inFlightStart(later: (MediaStream | Promise<MediaStream | null>)[] = []) {
      const inFlight = deferred<MediaStream | null>()
      const t = await start({ prepare: f => {
        f.openStream.mockReturnValueOnce(inFlight.promise)
        for (const result of later) result instanceof Promise ? f.openStream.mockReturnValueOnce(result) : f.openStream.mockResolvedValueOnce(result)
      } })
      expect(t.openStream, '前提：第一次取流还在路上').toHaveBeenCalledTimes(1)
      return { ...t, inFlight }
    }

    it('场景：取流还在路上，页面加载完了，之后才拿到画面——放掉这一路，立刻重取；重取后按时出帧就显示画面，全程不用等 5 秒', async () => {
      const t = await inFlightStart(), a = fakeStream()
      await reload(t.frame)
      expect(t.openStream, '还在路上时加载完成，不另开一路').toHaveBeenCalledTimes(1)
      t.inFlight.resolve(a.stream); await vi.advanceTimersByTimeAsync(0)
      expect(t.openStream, '拿到画面的这一刻立刻重取，不等 5 秒').toHaveBeenCalledTimes(2)
      expect(a.track.stop, '放掉这一路').toHaveBeenCalled()
      expect(t.pip.querySelectorAll('video')).toHaveLength(1)
      const video = videoIn(t.pip)
      expect(video?.srcObject, '挂的是重取拿到的画面').toBe(t.streams.at(-1)!.stream)
      await vi.advanceTimersByTimeAsync(100)
      firstFrame(video!); await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream).toHaveBeenCalledTimes(2)
      expect(t.showing()).toBe(true)
    })

    it('不占这一轮的额度：放掉之后重取的那一路播放被拒，仍能立刻重取一次，成功就显示画面', async () => {
      const a = fakeStream(), b = fakeStream()
      const t = await inFlightStart([b.stream])
      rejectStreams.add(b.stream)
      await reload(t.frame)
      t.inFlight.resolve(a.stream); await vi.advanceTimersByTimeAsync(0)
      expect(a.track.stop).toHaveBeenCalled()
      expect(b.track.stop, '重取的那一路播放被拒，也放掉').toHaveBeenCalled()
      expect(t.openStream, '放掉在途那一路不用额度，播放被拒还能用额度再取一次').toHaveBeenCalledTimes(3)
      const video = videoIn(t.pip)
      expect(video?.srcObject).toBe(t.streams.at(-1)!.stream)
      firstFrame(video!); await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream).toHaveBeenCalledTimes(3)
      expect(t.showing()).toBe(true)
    })

    it('边界：重取的那一路在途时又有页面加载完成，之后拿到画面——同样放掉、再重取，也不占额度', async () => {
      const second = deferred<MediaStream | null>(), a = fakeStream(), b = fakeStream(), c = fakeStream()
      const t = await inFlightStart([second.promise, c.stream])
      rejectStreams.add(c.stream)
      await reload(t.frame)
      t.inFlight.resolve(a.stream); await vi.advanceTimersByTimeAsync(0)
      expect(t.openStream, '第一次放掉，重取的第二次也在路上').toHaveBeenCalledTimes(2)
      expect(a.track.stop).toHaveBeenCalled()
      await reload(t.frame)
      second.resolve(b.stream); await vi.advanceTimersByTimeAsync(0)
      expect(b.track.stop, '第二次在途时又加载完了，同样放掉').toHaveBeenCalled()
      // 第三次拿到画面但播放被拒：前两次放掉都没用额度，所以还能立刻取第四次。
      expect(c.track.stop).toHaveBeenCalled()
      expect(t.openStream).toHaveBeenCalledTimes(4)
      const video = videoIn(t.pip)
      expect(video?.srcObject).toBe(t.streams.at(-1)!.stream)
      firstFrame(video!); await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream, '没有新的加载就不再重取，不会无限循环').toHaveBeenCalledTimes(4)
      expect(t.showing()).toBe(true)
    })

    it('边界：还在路上时页面加载完成好几次，拿到画面后也只重取一次', async () => {
      const t = await inFlightStart(), a = fakeStream()
      await reload(t.frame); await reload(t.frame); await reload(t.frame)
      t.inFlight.resolve(a.stream); await vi.advanceTimersByTimeAsync(0)
      expect(t.openStream).toHaveBeenCalledTimes(2)
      expect(a.track.stop).toHaveBeenCalled()
      firstFrame(videoIn(t.pip)!); await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream).toHaveBeenCalledTimes(2)
      expect(t.showing()).toBe(true)
    })

    it('对照：取流期间没有页面加载完成，拿到画面后正常出帧——保留这一路，不重取（回归保护）', async () => {
      const t = await inFlightStart(), a = fakeStream()
      t.inFlight.resolve(a.stream); await vi.advanceTimersByTimeAsync(0)
      expect(videoIn(t.pip)?.srcObject).toBe(a.stream)
      await vi.advanceTimersByTimeAsync(100)
      firstFrame(videoIn(t.pip)!); await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream).toHaveBeenCalledTimes(1)
      expect(a.track.stop).not.toHaveBeenCalled()
      expect(t.showing()).toBe(true)
    })

    it('对照：拿到画面、出了第一帧之后页面才加载完成——保留这一路，不重取（回归保护）', async () => {
      const t = await inFlightStart(), a = fakeStream()
      t.inFlight.resolve(a.stream); await vi.advanceTimersByTimeAsync(0)
      firstFrame(videoIn(t.pip)!); await vi.advanceTimersByTimeAsync(0)
      await reload(t.frame)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(t.openStream).toHaveBeenCalledTimes(1)
      expect(a.track.stop).not.toHaveBeenCalled()
      expect(videoIn(t.pip)?.srcObject).toBe(a.stream)
      expect(t.showing()).toBe(true)
    })
  })
})
