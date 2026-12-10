// @vitest-environment jsdom
/**
 * 画中画的 Chrome 画面源（浏览器运行时的 `chromeViewSource`），经真实执行接线：宿主经 serve 流推来的 Chrome 工具调用
 * 由真实的浏览器运行时执行，Chrome 通道与预览、调起 Chrome 都是预加载桥上的路由（browser-bridge-fixture）。
 * 断言看画面源推出来的卡片（id、标签名、宽高比、活动先后、有无），以及模型拿到的工具结果。
 *
 * 会改页面的动作之后给那个标签补截一张（稍后再补的那一张见 agent-view-chrome-settle-frame-*）；补截在途时同一标签的下一个动作等它做完；
 * 模型自己截图不换图、不补截；
 * 本轮一结束（不论原因）这个对话的卡片立刻消失；模型关掉这个标签、预览报标签不在，这张卡片消失。
 *
 * 预览帧与模型截图的宽高比各不相同（FRAME_A、FRAME_B、SHOT），从卡片的 aspect 能看出卡片用的是哪一张。
 * 「某件事没有发生」的断言前先做一次屏障 settle()：在另一个对话里对一个新标签做一次点击、等它的卡片出来。
 * 它在被测动作之后才开始，而且要走完整个工具往返，等它的卡片出来时，被测对话若会错误地出卡片、换帧，也早该推出来了。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetBrowserFixture, connectBrowserFixture, browserFixture, sessionFixture } from './helpers/react-browser-bridge'
import {
  CHROME_TAB, CHROME_TAB_2, SHOP, bridge, callTool, endTurn, invoked, resetHost, resultJson, seedSession, sendToolCall, stubPreload, turnIdOf,
  type BridgeRoute,
} from './helpers/browser-bridge-fixture'
import { isScheduledTurn, type AgentViewCard } from '@/lib/agent-view/agent-view-source'
import { CHROME_PREVIEW_SETTLE_MS } from '@/lib/agent-view/chrome-preview-queue'
import type { Message } from '@/types'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/services/browser-tool-bridge.service', async () => (await import('./helpers/browser-bridge-stub')).bridgeModule)

/** 预览帧：宽高比 4:3。 */
const FRAME_A = { width: 120, height: 90 }
/** 另一张预览帧：宽高比 9:16，用来看出卡片后来有没有换帧。 */
const FRAME_B = { width: 90, height: 160 }
/** 模型自己的视口截图：宽高比 2:1。 */
const SHOT = { width: 100, height: 50 }
const PREVIEW_URL = 'data:image/jpeg;base64,UFJFVklFVw=='
const SHOT_URL = 'data:image/jpeg;base64,TU9ERUw='
const aspectOf = (frame: { width: number; height: number }) => frame.width / frame.height

/** s2 自己分组里的标签（不同对话的分组不共用标签）。 */
const S2_TAB = 'external:instance-a:52'
/** s1 分组里用户自己拖进来的标签（handedOverOrigin 不为 null）：「关」只把它移出分组。 */
const HANDED_TAB = 'external:instance-a:44'
const BARRIER = 'barrier'
const tab = (id: string, url: string, handedOverOrigin: string | null = null) => ({ id, title: '标题', url, handedOverOrigin })
const GROUPS: Record<string, ReturnType<typeof tab>[]> = {
  s1: [
    tab(CHROME_TAB, `${SHOP}/cart`), tab(CHROME_TAB_2, 'https://docs.example/guide'),
    tab(HANDED_TAB, 'https://user.example/page', 'https://user.example'),
  ],
  s2: [tab(S2_TAB, 'https://other.example/')],
}
let barrierTabs: ReturnType<typeof tab>[] = []

const ok = (data: unknown) => ({ ok: true, data })
/** 动作层：截图按种类回不同尺寸，导航类回到达的地址，关页回已关闭，其余成功无数据。 */
function defaultAct(params: Record<string, any>) {
  switch (params.kind) {
    case 'screenshot':
      if (params.fullPage) return ok({ dataUrl: SHOT_URL, width: 100, height: 400, scale: 1, kind: 'fullPage', pageWidth: 100, pageHeight: 400 })
      if (params.region) return ok({ dataUrl: SHOT_URL, width: 160, height: 160, scale: 4, kind: 'region' })
      return ok({ dataUrl: SHOT_URL, ...SHOT, scale: 1, kind: 'viewport' })
    case 'close': return ok({ closed: true })
    case 'history_peek': return ok({ url: `${SHOP}/prev`, entryId: 3 })
    case 'navigate': case 'reload': case 'back': case 'forward': return ok({ url: `${SHOP}/next`, title: '下一页' })
    default: return ok(null)
  }
}

type PreviewReply = { frame: { width: number; height: number } } | { error: string } | 'hold'
/**
 * 预览路由：按标签给回复（缺省 FRAME_A）。`hold` 时请求挂着，等 `release` 才回；每次请求都记下，可等第 n 次请求到达。
 */
function previewRoute() {
  const replies = new Map<string, PreviewReply>()
  const held: { tabId: string; resolve: (envelope: unknown) => void }[] = []
  const requests: string[] = []
  const waiters = new Set<() => void>()
  const envelope = (reply: Exclude<PreviewReply, 'hold'>) => 'frame' in reply
    ? ok({ dataUrl: PREVIEW_URL, ...reply.frame })
    : { ok: false, error: { code: reply.error, message: reply.error } }
  return {
    route: (params: Record<string, any>) => {
      requests.push(params.tabId)
      for (const wake of [...waiters]) wake()
      const reply = replies.get(params.tabId) ?? { frame: FRAME_A }
      if (reply === 'hold') return new Promise(resolve => held.push({ tabId: params.tabId, resolve }))
      return envelope(reply)
    },
    /** 这个标签之后的预览请求都这样回。 */
    reply(tabId: string, reply: PreviewReply) { replies.set(tabId, reply) },
    /** 挂着的请求按这个回复交回，之后的请求也这样回。 */
    release(tabId: string, reply: Exclude<PreviewReply, 'hold'>) {
      replies.set(tabId, reply)
      for (const item of held.filter(entry => entry.tabId === tabId)) { held.splice(held.indexOf(item), 1); item.resolve(envelope(reply)) }
    },
    /** 等这个标签的第 count 次预览请求到达（事件驱动）。 */
    requested(tabId: string, count: number) {
      return new Promise<void>((resolve) => {
        const check = () => { if (requests.filter(id => id === tabId).length >= count) { waiters.delete(check); resolve() } }
        waiters.add(check)
        check()
      })
    },
  }
}

type Watcher = { latest(): readonly AgentViewCard[]; until(predicate: (cards: readonly AgentViewCard[]) => boolean): Promise<readonly AgentViewCard[]>; stop(): void }
const watchers: Watcher[] = []
/** 订阅一个会话的卡片：记下每次推送，`until` 等到最近一次推送满足条件（事件驱动）。 */
function watchCards(sessionId: string): Watcher {
  const pushes: (readonly AgentViewCard[])[] = []
  const waiters = new Set<() => void>()
  const stop = browserFixture().runtime.chromeViewSource.watch(sessionId, (cards) => {
    pushes.push([...cards])
    for (const wake of [...waiters]) wake()
  })
  expect(pushes.length, '订阅时要同步推一次当前整组').toBe(1)
  const latest = () => pushes[pushes.length - 1] ?? []
  const watcher: Watcher = {
    latest,
    until: predicate => new Promise((resolve) => {
      const check = () => { if (predicate(latest())) { waiters.delete(check); resolve(latest()) } }
      waiters.add(check)
      check()
    }),
    stop,
  }
  watchers.push(watcher)
  return watcher
}
const cardOf = (cards: readonly AgentViewCard[], id: string) => cards.find(card => card.id === id)
const has = (id: string) => (cards: readonly AgentViewCard[]) => cards.some(card => card.id === id)
const lacks = (id: string) => (cards: readonly AgentViewCard[]) => !cards.some(card => card.id === id)

let barrierWatcher: Watcher | undefined
let barrierSeq = 0
/** 屏障：在另一个对话里对一个新标签点一次，等它的卡片出来。 */
async function settle() {
  const tabId = `external:instance-a:${900 + ++barrierSeq}`
  barrierTabs.push(tab(tabId, 'https://barrier.example/'))
  barrierWatcher ??= watchCards(BARRIER)
  await callTool({ sessionId: BARRIER, tool: 'browser_click', args: { tabId, ref: 'e1' } })
  await barrierWatcher.until(has(tabId))
}

/** `routes` 补充或替换预加载桥上的其他路由（如扩展侧的关页 browser_external_close）。 */
function setup(options: { act?: (params: Record<string, any>) => unknown; messages?: Record<string, Message[]>; unattended?: (sessionId: string, turnId: string) => boolean; routes?: Record<string, BridgeRoute> } = {}) {
  for (const id of ['s1', 's2', 's1-next', BARRIER]) seedSession(id, { messages: options.messages?.[id] ?? [] })
  const preview = previewRoute()
  let focused!: () => void
  /** 主进程收到「调起 Chrome」请求时兑现。 */
  const focusRequested = new Promise<void>((resolve) => { focused = resolve })
  const { invoke, emit } = stubPreload({
    browser_external_group_list: params => ok({ tabs: params.conversationId === BARRIER ? barrierTabs : GROUPS[params.conversationId] ?? [] }),
    browser_external_act: params => options.act?.(params) ?? defaultAct(params),
    browser_external_preview: preview.route,
    browser_external_focus_chrome: () => { focused(); return ok({ ok: true }) },
    ...options.routes,
  })
  connectBrowserFixture(options.unattended ? { unattended: options.unattended } : {})
  return { invoke, emit, preview, focusRequested, runtime: browserFixture().runtime }
}
const click = (sessionId: string, tabId: string, turn = 1) => callTool({ sessionId, tool: 'browser_click', args: { tabId, ref: 'e1' }, turn })
/** 发到主进程动作层（browser_external_act）的请求里，有没有对这个标签点这个元素编号的点击。 */
const clickSent = (invoke: Parameters<typeof invoked>[0], tabId: string, ref: string) =>
  invoked(invoke, 'browser_external_act').some(params => params.tabId === tabId && params.kind === 'click' && params.ref === ref)

beforeEach(() => {
  resetBrowserFixture()
  barrierTabs = []; barrierWatcher = undefined; barrierSeq = 0
  bridge.requestPermission.mockClear()
  bridge.requestPermission.mockImplementation(async () => ({ result: 'allowed' }))
  bridge.complete.mockClear();
  (globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
})
afterEach(() => {
  for (const watcher of watchers.splice(0)) { try { watcher.stop() } catch { /* 运行时已撤 */ } }
  resetBrowserFixture()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('模型对 Chrome 标签做了会改页面的动作 → 出这个标签的卡片', () => {
  it.each([
    ['点击', 'browser_click', { ref: 'e1' }],
    ['悬停', 'browser_hover', { ref: 'e2' }],
    ['拖动', 'browser_drag', { fromX: 10, fromY: 10, toX: 40, toY: 20 }],
    ['填写', 'browser_fill', { ref: 'e3', text: '你好' }],
    ['逐字输入', 'browser_type', { text: 'abc' }],
    ['按键', 'browser_press', { key: 'Enter' }],
    ['滚动', 'browser_scroll', { deltaY: 300 }],
    ['按网址跳转（同站）', 'browser_navigate', { url: `${SHOP}/next` }],
    ['后退', 'browser_navigate', { direction: 'back' }],
    ['刷新', 'browser_reload', {}],
  ] as const)('%s：卡片 id 是标签编号，标签名是网址域名，宽高比是补截那一帧的，不给图标与光标', async (_label, tool, args) => {
    setup()
    const s1 = watchCards('s1')
    expect(s1.latest()).toEqual([])

    await callTool({ sessionId: 's1', tool, args: { tabId: CHROME_TAB, ...args } })
    const cards = await s1.until(has(CHROME_TAB))

    expect(cards).toHaveLength(1)
    const card = cardOf(cards, CHROME_TAB)!
    expect({ id: card.id, label: card.label, aspect: card.aspect, done: card.done, cursor: card.cursor })
      .toEqual({ id: CHROME_TAB, label: 'shop.example', aspect: aspectOf(FRAME_A), done: false, cursor: null })
    expect(card.icon).toBeUndefined()
  })
})

describe('模型自己截图不更新卡片，也不补截', () => {
  // 动作之后还有一张按计时补的截图。先把时钟推过去、让它补完（仍是 FRAME_A），之后再没有计时，
  // 截图本身换不换图才看得清，也不依赖用例跑多快（恢复真实定时器由文件顶层的 afterEach 负责）
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
  it.each([
    ['视口截图', {}],
    ['整页截图', { fullPage: true }],
    ['区域截图', { region: { x: 0, y: 0, width: 20, height: 20 } }],
  ] as const)('先有卡片后，%s：卡片的宽高比不变，没有新卡片', async (_label, args) => {
    const { preview } = setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))
    await vi.advanceTimersByTimeAsync(CHROME_PREVIEW_SETTLE_MS)
    await preview.requested(CHROME_TAB, 2)
    // 之后若再补截，卡片会换成宽高比不同的 FRAME_B
    preview.reply(CHROME_TAB, { frame: FRAME_B })

    await callTool({ sessionId: 's1', tool: 'browser_screenshot', args: { tabId: CHROME_TAB, ...args } })
    // 截图之后也不会稍后再补：时钟再推过一次补帧的等待
    await vi.advanceTimersByTimeAsync(CHROME_PREVIEW_SETTLE_MS)
    await settle()

    expect(s1.latest().map(card => [card.id, card.aspect])).toEqual([[CHROME_TAB, aspectOf(FRAME_A)]])
  })

  it('只截过图（视口、整页、区域）、从没做过动作的标签：没有卡片', async () => {
    setup()
    const s1 = watchCards('s1')
    for (const args of [{}, { fullPage: true }, { region: { x: 0, y: 0, width: 20, height: 20 } }]) {
      await callTool({ sessionId: 's1', tool: 'browser_screenshot', args: { tabId: CHROME_TAB, ...args } })
    }
    await settle()

    expect(s1.latest()).toEqual([])
  })
})

describe('只开网页、只读正文、只列标签 → 不出卡片', () => {
  it.each([
    ['用 Chrome 开网页', 'browser_open', { browser: 'chrome', url: `${SHOP}/new` }],
    ['读正文', 'browser_read', { tabId: CHROME_TAB }],
    ['列标签', 'browser_tabs', {}],
  ] as const)('%s：这个对话没有卡片', async (_label, tool, args) => {
    setup()
    const s1 = watchCards('s1')
    await callTool({ sessionId: 's1', tool, args })
    await settle()

    expect(s1.latest()).toEqual([])
  })
})

describe('补截在途时，同一标签的下一个模型动作等补截做完才发出', () => {
  it('第二个动作在补截返回之前不发到动作层，放开补截后照常发出、模型拿到结果；别的标签的动作不受影响', async () => {
    const { invoke, preview } = setup()
    const s1 = watchCards('s1')
    preview.reply(CHROME_TAB, 'hold')
    await click('s1', CHROME_TAB)
    await preview.requested(CHROME_TAB, 1)

    // 同一标签的第二个动作（点另一个元素编号，便于在动作层的请求里认出它）
    const second = sendToolCall({ sessionId: 's1', tool: 'browser_click', args: { tabId: CHROME_TAB, ref: 'e2' } })
    // 别的标签：动作照常做完、照常出卡片
    const other = await click('s1', CHROME_TAB_2)
    expect(other.success).toBe(true)
    await s1.until(has(CHROME_TAB_2))
    await settle()
    expect(clickSent(invoke, CHROME_TAB, 'e2'), '补截还挂着，同一标签的第二个动作不能发出').toBe(false)

    preview.release(CHROME_TAB, { frame: FRAME_A })
    const response = await second.response()

    expect(response.success).toBe(true)
    expect(clickSent(invoke, CHROME_TAB, 'e2')).toBe(true)
  })
})

describe('本轮结束（不论原因）→ 这个对话的 Chrome 卡片立刻消失', () => {
  it.each([
    ['正常做完', true],
    ['被停止、出错或宿主退出', false],
  ] as const)('%s：这个对话的卡片消失，别的对话的卡片还在', async (_label, completed) => {
    setup()
    const s1 = watchCards('s1'), s2 = watchCards('s2')
    await click('s1', CHROME_TAB)
    await click('s1', CHROME_TAB_2)
    await click('s2', S2_TAB)
    await s1.until(cards => has(CHROME_TAB)(cards) && has(CHROME_TAB_2)(cards))
    await s2.until(has(S2_TAB))

    endTurn('s1', 1, completed)
    await s1.until(cards => cards.length === 0)

    expect(s2.latest().map(card => card.id)).toEqual([S2_TAB])
  })

  it.each([
    ['正常做完', true],
    ['被停止', false],
  ] as const)('%s之后才到的补截结果：不再出卡片', async (_label, completed) => {
    const { preview } = setup()
    const s1 = watchCards('s1')
    preview.reply(CHROME_TAB, 'hold')
    await click('s1', CHROME_TAB)
    await preview.requested(CHROME_TAB, 1)

    endTurn('s1', 1, completed)
    preview.release(CHROME_TAB, { frame: FRAME_A })
    await settle()

    expect(s1.latest()).toEqual([])
  })

  it.each([
    ['正常做完', true],
    ['被停止', false],
  ] as const)('同一标签的动作正在等补截时这一轮%s：放开补截后这个动作不再发到动作层', async (_label, completed) => {
    // 轮末时这一轮在途的调用由接线作废、不再向宿主交回结果，所以这里只看它有没有发到动作层
    const { invoke, preview } = setup()
    preview.reply(CHROME_TAB, 'hold')
    await click('s1', CHROME_TAB)
    await preview.requested(CHROME_TAB, 1)
    sendToolCall({ sessionId: 's1', tool: 'browser_click', args: { tabId: CHROME_TAB, ref: 'e2' } })
    // 让第二个动作走到等补截的那一步，再结束这一轮
    await settle()

    endTurn('s1', 1, completed)
    preview.release(CHROME_TAB, { frame: FRAME_A })
    await settle()

    expect(clickSent(invoke, CHROME_TAB, 'e2')).toBe(false)
  })
})

describe('模型关掉了这个标签 → 这张卡片消失', () => {
  it('关掉的那张卡片消失，同一对话别的标签的卡片还在', async () => {
    setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await click('s1', CHROME_TAB_2)
    await s1.until(cards => has(CHROME_TAB)(cards) && has(CHROME_TAB_2)(cards))

    await callTool({ sessionId: 's1', tool: 'browser_close', args: { tabId: CHROME_TAB } })
    const cards = await s1.until(lacks(CHROME_TAB))

    expect(cards.map(card => card.id)).toEqual([CHROME_TAB_2])
  })

  it('关页被「离开此网站？」拦下、标签没关掉：卡片还在', async () => {
    setup({ act: params => params.kind === 'close' ? ok({ closed: false, dialog: { type: 'beforeunload', message: '' } }) : undefined })
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))

    await callTool({ sessionId: 's1', tool: 'browser_close', args: { tabId: CHROME_TAB } })
    await settle()

    expect(s1.latest().map(card => card.id)).toEqual([CHROME_TAB])
  })

  it('用户自己拖进分组的标签：「关」只把它移出分组（released），这张卡片也消失', async () => {
    setup({ routes: { browser_external_close: params => ok({ tabId: params.tabId, result: 'released' }) } })
    const s1 = watchCards('s1')
    await click('s1', HANDED_TAB)
    await s1.until(has(HANDED_TAB))

    const response = await callTool({ sessionId: 's1', tool: 'browser_close', args: { tabId: HANDED_TAB } })
    expect(resultJson(response)).toMatchObject({ status: 'ok', result: 'released' })
    await s1.until(lacks(HANDED_TAB))
  })
})

describe('用户在 Chrome 调试横幅上点「取消」→ 这个对话的卡片消失', () => {
  it('带这个对话编号的取消事件：这个对话的卡片消失，别的对话的卡片还在', async () => {
    const { emit } = setup()
    const s1 = watchCards('s1'), s2 = watchCards('s2')
    await click('s1', CHROME_TAB)
    await click('s2', S2_TAB)
    await s1.until(has(CHROME_TAB))
    await s2.until(has(S2_TAB))

    emit('browser_external_control_cancelled', { conversationId: 's1' })
    await s1.until(cards => cards.length === 0)

    expect(s2.latest().map(card => card.id)).toEqual([S2_TAB])
  })
})

describe('宿主重连 → Chrome 卡片全部清掉', () => {
  it('两个对话的卡片都消失', async () => {
    setup()
    const s1 = watchCards('s1'), s2 = watchCards('s2')
    await click('s1', CHROME_TAB)
    await click('s2', S2_TAB)
    await s1.until(has(CHROME_TAB))
    await s2.until(has(S2_TAB))

    await resetHost()
    await s1.until(cards => cards.length === 0)
    await s2.until(cards => cards.length === 0)
  })
})

describe('定时任务里的 Chrome 操作 → 不出卡片', () => {
  // 夹具的运行时按应用的做法注入「无人值守」判定：这一轮的消息里有定时任务的系统提示行（isScheduledTurn）
  const scheduleNote = (turnId: string): Message => ({
    id: `schedule-note:${turnId}`, sessionId: 's1', role: 'system', content: '', createdAt: 1, turnId,
    systemNote: { kind: 'schedule', scheduleIds: ['daily'] },
  } as Message)
  const unattended = (sessionId: string, turnId: string) => isScheduledTurn(sessionFixture.getSessionById(sessionId)?.messages ?? [], turnId)

  it('定时任务发起的这一轮操作了标签：没有卡片；同一对话下一轮有人看着时照常出卡片', async () => {
    setup({ messages: { s1: [scheduleNote(turnIdOf('s1', 1))] }, unattended })
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB, 1)
    await settle()
    expect(s1.latest()).toEqual([])

    endTurn('s1', 1, true)
    await click('s1', CHROME_TAB, 2)
    await s1.until(has(CHROME_TAB))
  })
})

describe('同一轮操作了两个 Chrome 标签 → 各一张卡片，后操作的活动时间更大', () => {
  it('两张卡片，标签名各是自己的域名，后操作的 activeAt 更大', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    setup()
    const s1 = watchCards('s1')
    vi.setSystemTime(new Date('2026-12-07T10:00:00Z'))
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))
    vi.setSystemTime(new Date('2026-12-07T10:00:05Z'))
    await click('s1', CHROME_TAB_2)
    const cards = await s1.until(has(CHROME_TAB_2))

    const first = cardOf(cards, CHROME_TAB)!, second = cardOf(cards, CHROME_TAB_2)!
    expect([first.label, second.label]).toEqual(['shop.example', 'docs.example'])
    expect(second.activeAt).toBeGreaterThan(first.activeAt)
  })

  it('A、B 先后各操作一次后再操作 A：A 拿到新帧时它的 activeAt 大于 B 的', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { preview } = setup()
    const s1 = watchCards('s1')
    vi.setSystemTime(new Date('2026-12-07T10:00:00Z'))
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))
    vi.setSystemTime(new Date('2026-12-07T10:00:05Z'))
    await click('s1', CHROME_TAB_2)
    await s1.until(has(CHROME_TAB_2))

    // 再操作 A 时补截换成宽高比不同的一帧，从 aspect 认出 A 已换上新帧
    preview.reply(CHROME_TAB, { frame: FRAME_B })
    vi.setSystemTime(new Date('2026-12-07T10:00:10Z'))
    await click('s1', CHROME_TAB)
    const cards = await s1.until(list => cardOf(list, CHROME_TAB)?.aspect === aspectOf(FRAME_B))

    expect(cardOf(cards, CHROME_TAB)!.activeAt).toBeGreaterThan(cardOf(cards, CHROME_TAB_2)!.activeAt)
  })
})

describe('补截失败：标签不在时撤掉卡片，别的错误保留上一帧，还没有帧时不出卡片', () => {
  it.each(['tab_not_found', 'tab_not_in_group'])('预览报标签不在（%s）：这张卡片消失', async (code) => {
    const { preview } = setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))

    preview.reply(CHROME_TAB, { error: code })
    await click('s1', CHROME_TAB)
    await s1.until(lacks(CHROME_TAB))
  })

  it('预览报别的错（如命令超时）：卡片保留，宽高比还是上一帧的', async () => {
    const { preview } = setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))

    preview.reply(CHROME_TAB, { error: 'command_timeout' })
    await click('s1', CHROME_TAB)
    await preview.requested(CHROME_TAB, 2)
    await settle()

    expect(s1.latest().map(card => [card.id, card.aspect])).toEqual([[CHROME_TAB, aspectOf(FRAME_A)]])
  })

  it.each(['command_failed', 'tab_not_found'])('第一次补截就失败（%s）：不出卡片', async (code) => {
    const { preview } = setup()
    const s1 = watchCards('s1')
    preview.reply(CHROME_TAB, { error: code })
    await click('s1', CHROME_TAB)
    await preview.requested(CHROME_TAB, 1)
    await settle()

    expect(s1.latest()).toEqual([])
  })
})

describe('点 Chrome 卡片 → Chrome 被调到前台', () => {
  it('调用卡片的 focus()：请求主进程调起 Chrome', async () => {
    const { invoke, focusRequested } = setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    const cards = await s1.until(has(CHROME_TAB))

    cardOf(cards, CHROME_TAB)!.focus()
    await focusRequested

    expect(invoked(invoke, 'browser_external_focus_chrome')).toHaveLength(1)
  })
})

describe('会话被接替 → 卡片跟到新会话', () => {
  it('新会话订阅得到这张卡片（id、标签名、宽高比不变），旧会话没有', async () => {
    const { runtime } = setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))

    runtime.moveSession('s1', 's1-next')
    await s1.until(cards => cards.length === 0)
    const moved = await watchCards('s1-next').until(has(CHROME_TAB))

    const card = cardOf(moved, CHROME_TAB)!
    expect([card.label, card.aspect]).toEqual(['shop.example', aspectOf(FRAME_A)])
  })
})

describe('模型拿到的 Chrome 工具结果不因补截改变', () => {
  const ACT_NOTE = '动作层交回的对话框说明'
  const clickWithDialog = (params: Record<string, any>) => params.kind === 'click' ? ok({ dialog: { type: 'alert', message: ACT_NOTE } }) : undefined

  it('补截卡住时模型照样先拿到点击结果；结果就是动作层交回的，补截前后同一个动作的结果一样', async () => {
    const { preview } = setup({ act: clickWithDialog })
    const s1 = watchCards('s1')
    preview.reply(CHROME_TAB, 'hold')

    const first = await click('s1', CHROME_TAB)
    expect(first.success).toBe(true)
    expect(JSON.stringify(first)).toContain(ACT_NOTE)
    expect(JSON.stringify(first)).not.toContain(PREVIEW_URL)
    expect(first.contentItems.some(item => item.type === 'inputImage')).toBe(false)

    preview.release(CHROME_TAB, { frame: FRAME_A })
    await s1.until(has(CHROME_TAB))
    const second = await click('s1', CHROME_TAB)
    expect(second).toEqual(first)
  })

  it('有卡片之后模型截视口图：拿到的是动作层交回的那张图，不是补截的', async () => {
    setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))

    const response = await callTool({ sessionId: 's1', tool: 'browser_screenshot', args: { tabId: CHROME_TAB } })
    expect(response.success).toBe(true)
    expect(response.contentItems.filter(item => item.type === 'inputImage').map(item => item.imageUrl)).toEqual([SHOT_URL])
    expect(JSON.stringify(response)).not.toContain(PREVIEW_URL)
  })
})

