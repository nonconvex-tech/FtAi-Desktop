// @vitest-environment jsdom
/**
 * 画中画 Chrome 这一路的「稍后补一帧」，经真实浏览器运行时接线（写法照 agent-view-chrome-source.test.ts）：
 * 宿主经 serve 流推来的 Chrome 工具调用由真实的浏览器运行时执行，Chrome 通道与预览都是预加载桥上的路由。
 * 断言看预览路由收到的请求（哪个标签、哪个对话）、画面源推出的卡片（有无、宽高比）与模型拿到的工具结果。
 *
 * 约定：会改页面的动作之后，结果交回后照旧立刻补截一张；再过 CHROME_PREVIEW_SETTLE_MS 补截第二张，卡片换成这一张。
 * 卡片被去掉的地方（轮末、横幅「取消」、模型关页、预览报标签不在、宿主重连）不再补这一张。
 *
 * 时间用假定时器（只替换 setTimeout / clearTimeout），在运行时接好之后、第一个动作之前装上。
 * 不用夹具的 callTool 等结果：它经 vi.waitFor 轮询，开着假定时器时每轮都把时钟推进 50 毫秒，
 * 会搅乱「推进到 CHROME_PREVIEW_SETTLE_MS - 1」这类断言。这里改为记下界面交回宿主的结果，事件驱动地等。
 *
 * 预览帧的宽高比各不相同（FRAME_A 是立刻补的那张，FRAME_B 是稍后补的那张），从卡片的 aspect 看得出卡片用的是哪一张。
 * 断言前先推进假定时器（期间让出宏任务），再做一次屏障 settle()：在另一个对话里对一个新标签点一次、等它的卡片出来。
 * 它在推进之后才开始，而且要走完整个工具往返，等它的卡片出来时，到点触发的补截若会发出、换帧，也早该发出、换好了。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetBrowserFixture, connectBrowserFixture, browserFixture } from './helpers/react-browser-bridge'
import {
  CHROME_TAB, CHROME_TAB_2, NONCE, SHOP, bridge, endTurn, resetHost, seedSession, sendToolCall, stubPreload,
} from './helpers/browser-bridge-fixture'
import { browserToolResult, type DynamicToolResponse } from './helpers/browser-tool-harness'
import { CHROME_PREVIEW_SETTLE_MS } from '@/lib/agent-view/chrome-preview-queue'
import type { AgentViewCard } from '@/lib/agent-view/agent-view-source'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/services/browser-tool-bridge.service', async () => (await import('./helpers/browser-bridge-stub')).bridgeModule)

/** 立刻补的那一帧：宽高比 4:3。 */
const FRAME_A = { width: 120, height: 90 }
/** 稍后补的那一帧：宽高比 9:16。 */
const FRAME_B = { width: 90, height: 160 }
/** 模型自己的视口截图：宽高比 2:1。 */
const SHOT = { width: 100, height: 50 }
const PREVIEW_URL = 'data:image/jpeg;base64,UFJFVklFVw=='
const SHOT_URL = 'data:image/jpeg;base64,TU9ERUw='
const aspectOf = (frame: { width: number; height: number }) => frame.width / frame.height
/** 等待期间的某一刻（早于到点）：用来在计时途中插入别的事。 */
const MIDWAY = Math.floor(CHROME_PREVIEW_SETTLE_MS / 2)

/** s2 自己分组里的标签（不同对话的分组不共用标签）。 */
const S2_TAB = 'external:instance-a:52'
const BARRIER = 'barrier'
const tab = (id: string, url: string) => ({ id, title: '标题', url, handedOverOrigin: null })
const GROUPS: Record<string, ReturnType<typeof tab>[]> = {
  s1: [tab(CHROME_TAB, `${SHOP}/cart`), tab(CHROME_TAB_2, 'https://docs.example/guide')],
  s2: [tab(S2_TAB, 'https://other.example/')],
}
let barrierTabs: ReturnType<typeof tab>[] = []

interface Deferred<T> { promise: Promise<T>; resolve(value: T): void }
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

/** 推进假定时器，期间让出宏任务，到点触发的补截链条随之跑完。 */
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

const ok = (data: unknown) => ({ ok: true, data })
/** 动作层：截图回模型截图，导航类回到达的地址，关页回已关闭，其余成功无数据。 */
function defaultAct(params: Record<string, any>) {
  switch (params.kind) {
    case 'screenshot': return ok({ dataUrl: SHOT_URL, ...SHOT, scale: 1, kind: 'viewport' })
    case 'close': return ok({ closed: true })
    case 'history_peek': return ok({ url: `${SHOP}/prev`, entryId: 3 })
    case 'navigate': case 'reload': case 'back': case 'forward': return ok({ url: `${SHOP}/next`, title: '下一页' })
    default: return ok(null)
  }
}

type PreviewReply = { frame: { width: number; height: number } } | { error: string }
/** 预览路由：按标签给回复（缺省 FRAME_A），每次请求记下标签与对话。 */
function previewRoute() {
  const replies = new Map<string, PreviewReply>()
  const requests: { tabId: string; conversationId: string }[] = []
  return {
    route: (params: Record<string, any>) => {
      requests.push({ tabId: params.tabId, conversationId: params.conversationId })
      const reply = replies.get(params.tabId) ?? { frame: FRAME_A }
      return 'frame' in reply
        ? ok({ dataUrl: PREVIEW_URL, ...reply.frame })
        : { ok: false, error: { code: reply.error, message: reply.error } }
    },
    /** 这个标签之后的预览请求都这样回。 */
    reply(tabId: string, reply: PreviewReply) { replies.set(tabId, reply) },
    /** 这个标签收到过的预览请求，按先后取各自带的对话编号。 */
    sessions(tabId: string) { return requests.filter(item => item.tabId === tabId).map(item => item.conversationId) },
  }
}

/** 界面交回宿主的结果，按调用编号记下。 */
const completions = new Map<string, unknown>()
const completionWaiters = new Set<() => void>()
/** 宿主推来一次调用，等界面交回结果（事件驱动），按宿主的整理方式变成模型拿到的结果。 */
function call(input: { sessionId: string; tool: string; args?: Record<string, unknown>; turn?: number }): Promise<DynamicToolResponse> {
  const { callId } = sendToolCall(input)
  return new Promise((resolve) => {
    const check = () => {
      if (!completions.has(callId)) return
      completionWaiters.delete(check)
      resolve(browserToolResult(completions.get(callId), { nonce: () => NONCE }))
    }
    completionWaiters.add(check)
    check()
  })
}
const click = (sessionId: string, tabId: string, turn = 1) => call({ sessionId, tool: 'browser_click', args: { tabId, ref: 'e1' }, turn })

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
const has = (id: string) => (cards: readonly AgentViewCard[]) => cards.some(card => card.id === id)
const lacks = (id: string) => (cards: readonly AgentViewCard[]) => !cards.some(card => card.id === id)
/** 这个会话此刻各张卡片的 [标签, 宽高比]。 */
const shown = (watcher: Watcher) => watcher.latest().map(card => [card.id, card.aspect])

let barrierWatcher: Watcher | undefined
let barrierSeq = 0
/** 屏障：在另一个对话里对一个新标签点一次，等它的卡片出来。 */
async function settle() {
  const tabId = `external:instance-a:${900 + ++barrierSeq}`
  barrierTabs.push(tab(tabId, 'https://barrier.example/'))
  barrierWatcher ??= watchCards(BARRIER)
  await click(BARRIER, tabId)
  await barrierWatcher.until(has(tabId))
}

/** 接好运行时后装上假定时器。`act` 返回 undefined 时用缺省的动作层回复。 */
function setup(options: { act?: (params: Record<string, any>) => unknown } = {}) {
  for (const id of ['s1', 's2', BARRIER]) seedSession(id)
  const preview = previewRoute()
  const { emit } = stubPreload({
    browser_external_group_list: params => ok({ tabs: params.conversationId === BARRIER ? barrierTabs : GROUPS[params.conversationId] ?? [] }),
    browser_external_act: params => options.act?.(params) ?? defaultAct(params),
    browser_external_preview: preview.route,
  })
  connectBrowserFixture()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  return { emit, preview }
}

beforeEach(() => {
  resetBrowserFixture()
  barrierTabs = []; barrierWatcher = undefined; barrierSeq = 0
  completions.clear(); completionWaiters.clear()
  bridge.requestPermission.mockClear()
  bridge.requestPermission.mockImplementation(async () => ({ result: 'allowed' }))
  bridge.complete.mockReset()
  bridge.complete.mockImplementation(async (callId: string, outcome: unknown) => {
    completions.set(callId, outcome)
    for (const wake of [...completionWaiters]) wake()
  });
  (globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
})
afterEach(() => {
  for (const watcher of watchers.splice(0)) { try { watcher.stop() } catch { /* 运行时已撤 */ } }
  resetBrowserFixture()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('场景 1：模型对 Chrome 标签做了会改页面的动作 → 立刻补一张，过 CHROME_PREVIEW_SETTLE_MS 再补一张', () => {
  it.each([
    ['点击（click）', 'browser_click', { ref: 'e1' }],
    ['悬停（hover）', 'browser_hover', { ref: 'e2' }],
    ['拖动（drag）', 'browser_drag', { fromX: 10, fromY: 10, toX: 40, toY: 20 }],
    ['填写（fill）', 'browser_fill', { ref: 'e3', text: '你好' }],
    ['逐字输入（type）', 'browser_type', { text: 'abc' }],
    ['按键（press）', 'browser_press', { key: 'Enter' }],
    ['滚动（scroll）', 'browser_scroll', { deltaY: 300 }],
    ['按网址跳转（navigate）', 'browser_navigate', { url: `${SHOP}/next` }],
    ['后退（back）', 'browser_navigate', { direction: 'back' }],
    ['前进（forward）', 'browser_navigate', { direction: 'forward' }],
    ['刷新（reload）', 'browser_reload', {}],
    ['选择下拉项（select）', 'browser_select', { ref: 'e4', value: '北京' }],
    ['上传文件（upload）', 'browser_upload', { ref: 'e5', paths: ['/tmp/ftai-upload-sample.txt'] }],
    ['处理对话框（dialog）', 'browser_dialog', { action: 'dismiss' }],
  ] as const)('%s：结果交回后立刻补一张；到点之前不再补；到点再补一张（带这个对话），卡片换成这一张', async (_label, tool, args) => {
    const { preview } = setup()
    const s1 = watchCards('s1')

    const response = await call({ sessionId: 's1', tool, args: { tabId: CHROME_TAB, ...args } })
    expect(response.success).toBe(true)
    await s1.until(has(CHROME_TAB))
    expect(preview.sessions(CHROME_TAB), '结果交回后立刻补一张').toEqual(['s1'])
    preview.reply(CHROME_TAB, { frame: FRAME_B })

    await advance(CHROME_PREVIEW_SETTLE_MS - 1)
    await settle()
    expect(preview.sessions(CHROME_TAB), '到点之前不补').toEqual(['s1'])
    expect(shown(s1)).toEqual([[CHROME_TAB, aspectOf(FRAME_A)]])

    await advance(1)
    await settle()
    expect(preview.sessions(CHROME_TAB), '到点补一张，带这个对话').toEqual(['s1', 's1'])
    expect(shown(s1), '卡片换成稍后补的那一张').toEqual([[CHROME_TAB, aspectOf(FRAME_B)]])
  })
})

describe('场景 3：等待期间模型只做了只读的事 → 它本身不补截，稍后那一张照常补', () => {
  it.each([
    ['读正文', 'browser_read', { tabId: CHROME_TAB }],
    ['列标签', 'browser_tabs', {}],
    ['取结构', 'browser_snapshot', { tabId: CHROME_TAB }],
    ['等待加载完', 'browser_wait', { tabId: CHROME_TAB, until: 'load' }],
    ['模型自己截图', 'browser_screenshot', { tabId: CHROME_TAB }],
  ] as const)('等待期间%s：做完后没有新的预览请求；到点照常补一张，卡片换成这一张', async (_label, tool, args) => {
    const { preview } = setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))
    preview.reply(CHROME_TAB, { frame: FRAME_B })

    await advance(MIDWAY)
    const response = await call({ sessionId: 's1', tool, args })
    expect(response.success).toBe(true)
    await settle()
    expect(preview.sessions(CHROME_TAB), '只读的事本身不补截').toEqual(['s1'])

    await advance(CHROME_PREVIEW_SETTLE_MS - MIDWAY)
    await settle()
    expect(preview.sessions(CHROME_TAB), '到点照常补一张').toEqual(['s1', 's1'])
    expect(shown(s1)).toEqual([[CHROME_TAB, aspectOf(FRAME_B)]])
  })
})

describe('场景 4：到点时这个标签上正有模型动作在跑 → 等动作做完再补', () => {
  it.each([
    ['等待', 'browser_wait', { until: 'load' }, 'wait'],
    ['取结构', 'browser_snapshot', {}, 'snapshot'],
  ] as const)('到点时这个标签正在%s：到点不发预览请求；动作做完、模型拿到结果后才补，卡片换成这一张', async (_label, tool, args, kind) => {
    const reached = deferred(), gate = deferred()
    const { preview } = setup({
      act: params => {
        if (params.kind !== kind) return undefined
        reached.resolve()
        return gate.promise.then(() => defaultAct(params))
      },
    })
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))
    preview.reply(CHROME_TAB, { frame: FRAME_B })

    await advance(MIDWAY)
    const pending = call({ sessionId: 's1', tool, args: { tabId: CHROME_TAB, ...args } })
    await reached.promise
    await advance(CHROME_PREVIEW_SETTLE_MS - MIDWAY)
    await settle()
    expect(preview.sessions(CHROME_TAB), '动作还在跑，到点也不补').toEqual(['s1'])

    gate.resolve()
    expect((await pending).success).toBe(true)
    await settle()
    expect(preview.sessions(CHROME_TAB), '动作做完后补上到点的那一张').toEqual(['s1', 's1'])
    expect(shown(s1)).toEqual([[CHROME_TAB, aspectOf(FRAME_B)]])
  })
})

describe('场景 5：到点前卡片被去掉 → 不再补这一张（不发预览请求）', () => {
  // 每条都带一个没被去掉卡片的对照标签：它到点照常补，说明这一刻确实到了点，「没补」不是因为稍后补帧根本没发生

  it.each([
    ['正常做完', true],
    ['被停止、出错或宿主退出', false],
  ] as const)('到点前本轮%s：这个对话不再发预览请求、卡片没有了；别的对话照常到点补', async (_label, completed) => {
    const { preview } = setup()
    const s1 = watchCards('s1'), s2 = watchCards('s2')
    await click('s1', CHROME_TAB)
    await click('s2', S2_TAB)
    await s1.until(has(CHROME_TAB))
    await s2.until(has(S2_TAB))
    preview.reply(CHROME_TAB, { frame: FRAME_B })
    preview.reply(S2_TAB, { frame: FRAME_B })

    await advance(MIDWAY)
    endTurn('s1', 1, completed)
    await s1.until(cards => cards.length === 0)
    await advance(CHROME_PREVIEW_SETTLE_MS - MIDWAY)
    await settle()

    expect(preview.sessions(CHROME_TAB), '本轮已结束，不再补').toEqual(['s1'])
    expect(s1.latest()).toEqual([])
    expect(preview.sessions(S2_TAB), '对照：别的对话到点照常补').toEqual(['s2', 's2'])
    expect(shown(s2)).toEqual([[S2_TAB, aspectOf(FRAME_B)]])
  })

  it('到点前用户在调试横幅上点了「取消」：这个对话不再发预览请求、卡片没有了；别的对话照常到点补', async () => {
    const { emit, preview } = setup()
    const s1 = watchCards('s1'), s2 = watchCards('s2')
    await click('s1', CHROME_TAB)
    await click('s2', S2_TAB)
    await s1.until(has(CHROME_TAB))
    await s2.until(has(S2_TAB))
    preview.reply(CHROME_TAB, { frame: FRAME_B })
    preview.reply(S2_TAB, { frame: FRAME_B })

    await advance(MIDWAY)
    emit('browser_external_control_cancelled', { conversationId: 's1' })
    await s1.until(cards => cards.length === 0)
    await advance(CHROME_PREVIEW_SETTLE_MS - MIDWAY)
    await settle()

    expect(preview.sessions(CHROME_TAB), '已取消，不再补').toEqual(['s1'])
    expect(s1.latest()).toEqual([])
    expect(preview.sessions(S2_TAB), '对照：别的对话到点照常补').toEqual(['s2', 's2'])
    expect(shown(s2)).toEqual([[S2_TAB, aspectOf(FRAME_B)]])
  })

  it('到点前模型关掉了这个标签：关掉的标签不再发预览请求、卡片没有了；同一对话别的标签照常到点补', async () => {
    const { preview } = setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await click('s1', CHROME_TAB_2)
    await s1.until(cards => has(CHROME_TAB)(cards) && has(CHROME_TAB_2)(cards))
    preview.reply(CHROME_TAB, { frame: FRAME_B })
    preview.reply(CHROME_TAB_2, { frame: FRAME_B })

    await advance(MIDWAY)
    const closed = await call({ sessionId: 's1', tool: 'browser_close', args: { tabId: CHROME_TAB } })
    expect(closed.success).toBe(true)
    await s1.until(lacks(CHROME_TAB))
    await advance(CHROME_PREVIEW_SETTLE_MS - MIDWAY)
    await settle()

    expect(preview.sessions(CHROME_TAB), '已关掉，不再补').toEqual(['s1'])
    expect(preview.sessions(CHROME_TAB_2), '对照：别的标签到点照常补').toEqual(['s1', 's1'])
    expect(shown(s1)).toEqual([[CHROME_TAB_2, aspectOf(FRAME_B)]])
  })

  it('到点前预览报这个标签不在（tab_not_found）：不再发预览请求、卡片没有了；同一对话别的标签照常到点补', async () => {
    const { preview } = setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))

    // 再做一个动作，它立刻补的那张报标签不在，卡片随之去掉；同时对照标签也做一个动作
    preview.reply(CHROME_TAB, { error: 'tab_not_found' })
    await click('s1', CHROME_TAB)
    await click('s1', CHROME_TAB_2)
    await s1.until(cards => lacks(CHROME_TAB)(cards) && has(CHROME_TAB_2)(cards))
    preview.reply(CHROME_TAB, { frame: FRAME_B })
    preview.reply(CHROME_TAB_2, { frame: FRAME_B })

    await advance(CHROME_PREVIEW_SETTLE_MS)
    await settle()

    expect(preview.sessions(CHROME_TAB), '标签不在了，不再补').toEqual(['s1', 's1'])
    expect(preview.sessions(CHROME_TAB_2), '对照：别的标签到点照常补').toEqual(['s1', 's1'])
    expect(shown(s1)).toEqual([[CHROME_TAB_2, aspectOf(FRAME_B)]])
  })

  it('到点前宿主重连：重连前动过的标签不再发预览请求、卡片没有了；重连后新动的标签照常到点补', async () => {
    const { preview } = setup()
    const s1 = watchCards('s1'), s2 = watchCards('s2')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))
    preview.reply(CHROME_TAB, { frame: FRAME_B })

    await advance(MIDWAY)
    await resetHost()
    await s1.until(cards => cards.length === 0)
    // 对照：重连之后另一个对话动一个标签，它从这一刻起计时
    await click('s2', S2_TAB)
    await s2.until(has(S2_TAB))
    preview.reply(S2_TAB, { frame: FRAME_B })

    await advance(CHROME_PREVIEW_SETTLE_MS - MIDWAY)
    await settle()
    expect(preview.sessions(CHROME_TAB), '重连前动过的标签不再补').toEqual(['s1'])
    expect(s1.latest()).toEqual([])

    await advance(MIDWAY)
    await settle()
    expect(preview.sessions(CHROME_TAB), '重连前动过的标签始终不补').toEqual(['s1'])
    expect(preview.sessions(S2_TAB), '对照：重连后新动的标签到点照常补').toEqual(['s2', 's2'])
    expect(shown(s2)).toEqual([[S2_TAB, aspectOf(FRAME_B)]])
  })
})

describe('场景 7：稍后那一张补截失败 → 标签不在了卡片消失，其他失败保留上一帧', () => {
  it.each(['tab_not_found', 'tab_not_in_group'])('稍后那一张报标签不在（%s）：卡片消失', async (code) => {
    const { preview } = setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))
    preview.reply(CHROME_TAB, { error: code })

    await advance(CHROME_PREVIEW_SETTLE_MS)
    await settle()

    expect(preview.sessions(CHROME_TAB), '到点补过一张').toEqual(['s1', 's1'])
    expect(s1.latest(), '标签不在了，卡片消失').toEqual([])
  })

  it('稍后那一张报别的错（command_failed）：卡片保留，宽高比还是立刻补的那一帧', async () => {
    const { preview } = setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))
    preview.reply(CHROME_TAB, { error: 'command_failed' })

    await advance(CHROME_PREVIEW_SETTLE_MS)
    await settle()

    expect(preview.sessions(CHROME_TAB), '到点补过一张').toEqual(['s1', 's1'])
    expect(shown(s1), '保留上一帧').toEqual([[CHROME_TAB, aspectOf(FRAME_A)]])
  })
})

describe('场景 8（回归）：模型拿到的工具结果与拿到结果的时机不因稍后补帧改变；模型自己截图不更新卡片', () => {
  const ACT_NOTE = '动作层交回的对话框说明'
  const clickWithDialog = (params: Record<string, any>) => params.kind === 'click' ? ok({ dialog: { type: 'alert', message: ACT_NOTE } }) : undefined

  it('时钟不推进就拿到点击结果（不等稍后补帧），结果就是动作层交回的；稍后补帧做过之后，同一个动作的结果不变', async () => {
    const { preview } = setup({ act: clickWithDialog })
    const s1 = watchCards('s1')

    const first = await click('s1', CHROME_TAB)
    expect(first.success).toBe(true)
    expect(JSON.stringify(first)).toContain(ACT_NOTE)
    expect(JSON.stringify(first)).not.toContain(PREVIEW_URL)
    expect(first.contentItems.some(item => item.type === 'inputImage')).toBe(false)
    await s1.until(has(CHROME_TAB))

    await advance(CHROME_PREVIEW_SETTLE_MS)
    await settle()
    expect(preview.sessions(CHROME_TAB), '前提：稍后那一张已经补过').toEqual(['s1', 's1'])

    const second = await click('s1', CHROME_TAB)
    expect(second).toEqual(first)
  })

  it('稍后那一张补过之后模型截视口图：拿到的是动作层交回的那张，不是补截的；卡片仍是稍后补的那一帧，也不因截图再补', async () => {
    const { preview } = setup()
    const s1 = watchCards('s1')
    await click('s1', CHROME_TAB)
    await s1.until(has(CHROME_TAB))
    preview.reply(CHROME_TAB, { frame: FRAME_B })
    await advance(CHROME_PREVIEW_SETTLE_MS)
    await settle()
    expect(shown(s1), '前提：卡片已换成稍后补的那一帧').toEqual([[CHROME_TAB, aspectOf(FRAME_B)]])

    const response = await call({ sessionId: 's1', tool: 'browser_screenshot', args: { tabId: CHROME_TAB } })
    expect(response.success).toBe(true)
    expect(response.contentItems.flatMap(item => item.type === 'inputImage' ? [item.imageUrl] : [])).toEqual([SHOT_URL])
    expect(JSON.stringify(response)).not.toContain(PREVIEW_URL)
    await settle()

    expect(shown(s1)).toEqual([[CHROME_TAB, aspectOf(FRAME_B)]])
    expect(preview.sessions(CHROME_TAB)).toEqual(['s1', 's1'])
  })
})
