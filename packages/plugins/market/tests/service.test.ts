/**
 * 服务层（编译产物，含 @Remote 装饰器）：宿主的会话、agent、会话投影与账号服务用替身。
 * 报价流：行情源由宿主按身份取、连接期间沿用；新开的流接管连接、旧流结束；最后一条流结束后稍等再断开；代码不合格时拒绝。
 * 行情 REST：路径与参数、不带登录头、失败的归类；按 Cache-Control 复用响应、并发请求合成一次、同时在途至多 6 个。
 * 行情卡片快照：写进会话日志、同一张卡只写一次（并发写也是）、按旧版规则校验、轮次不能超过会话当前的轮次、会话不在运行时拒绝。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from 'cordis'
import {
  installRuntime, pluginRecordOf, type ProjectionDefinition, type SessionEvent, type SessionHandle,
} from '@ftai/plugin-sdk/host'
import type { FtaiRequest } from '@ftai/plugin-sdk-internal/host'
import FtaiMarket, { STOCK_CARD_RECORD, type StockCardSnapshotInput } from '../lib/index.js'
import { fakeSource, TRUSTED_CA, until, type FakeSource } from './helpers.ts'

let current: Context | undefined
const sources: FakeSource[] = []
afterEach(async () => {
  await current?.fiber.dispose()
  current = undefined
  for (const source of sources.splice(0)) await source.close()
})

/** 宿主上的会话：插件记录追加进事件，投影按序折叠全部事件（插件进程里由运行时做）。 */
const sessions = new Map<string, { handle: SessionHandle; events: SessionEvent[] }>()
installRuntime({
  appendPluginRecord: async (session, type, data) => {
    const events = sessions.get(session.id)!.events
    events.push({ type, seq: events.length, time: Date.now(), data, ignorable: true })
    return events.length - 1
  },
  mountRemote: () => () => {},
})

/** 账号服务的替身：记下经它发的请求，按路径作答（转成宿主答复的 `{ status, body, headers }`）；`userId` 为 null 时是未登录。 */
interface FakeAccount {
  userId: string | null
  requests: Array<{ path: string; anonymous: boolean }>
  answer(path: string): Response | Promise<Response>
}

/** @param answer - 账号服务的作答；为 null 时不提供账号服务。 */
async function harness(answer: FakeAccount['answer'] | null = () => Response.json(null)) {
  const ctx = current = new Context()
  sessions.clear()
  const projections: ProjectionDefinition<string, unknown>[] = []
  await ctx.plugin(class extends Service {
    constructor(ctx: Context) {
      super(ctx, 'sessionProjections')
    }

    register(definition: ProjectionDefinition<string, unknown>) {
      projections.push(definition)
      return () => {}
    }

    async stateOf(session: SessionHandle, key: string) {
      const definition = projections.find((candidate) => candidate.key === key)
      const events = sessions.get(session.id)?.events ?? []
      return definition && events.reduce((state, event) => definition.apply(state, event), definition.init(session.header))
    }
  })
  await ctx.plugin(class extends Service {
    constructor(ctx: Context) {
      super(ctx, 'agents')
    }

    get(id: string) {
      const session = sessions.get(id)
      return session && { id, session: session.handle, ctx: {} }
    }

    list() {
      return []
    }
  })
  const account: FakeAccount = { userId: 'u1', requests: [], answer: answer ?? (() => Response.json(null)) }
  if (answer !== null) {
    await ctx.plugin(class extends Service {
      constructor(ctx: Context) {
        super(ctx, 'ftaiAccount')
      }

      async currentUserId() {
        return account.userId
      }

      async request(path: string, init: FtaiRequest) {
        account.requests.push({ path, anonymous: init.anonymous === true })
        const response = await account.answer(path)
        return { status: response.status, body: await response.text(), headers: [...response.headers] }
      }
    })
  }
  await ctx.plugin(FtaiMarket, { timing: { flushMs: 20, retryDelaysMs: [20] } })
  /** 一个运行中的会话，已经开过 `turns` 轮。 */
  const live = (id: string, turns: number) => {
    const events: SessionEvent[] = Array.from({ length: turns }, (_, index) => ({ type: 'turn/start', seq: index, time: 1, data: { turn: index + 1 } }))
    sessions.set(id, { handle: { id, header: {} }, events })
    return events
  }
  return { ctx, service: ctx.ftaiMarket, live, account }
}

const SOURCES_PATH = '/api/v1/desktop/market/realtime-sources'

function sourcesAnswer(source: FakeSource): FakeAccount['answer'] {
  return path => path === SOURCES_PATH ? Response.json([{ id: 'a', url: source.url, ca_pem: TRUSTED_CA }]) : Response.json(null)
}

/** 收一条报价流：返回收到的批次与取消函数。 */
function consume(stream: AsyncIterable<unknown[]>) {
  const batches: unknown[][] = []
  let ended = false
  let failure: unknown
  const done = (async () => {
    try {
      for await (const batch of stream) batches.push(batch)
    } catch (error) {
      failure = error
    } finally {
      ended = true
    }
  })()
  return { batches, done, get ended() { return ended }, get failure() { return failure } }
}

describe('报价流', () => {
  it('推合批的原始报价；新开的流接管同一条连接，旧流结束；最后一条流结束后稍等即断开，行情源下次开流重取', async () => {
    const source = await fakeSource()
    sources.push(source)
    const { service, account } = await harness(path => sourcesAnswer(source)(path))
    const sourceRequests = () => account.requests.filter(request => request.path === SOURCES_PATH)

    const first = new AbortController()
    const a = consume(service.quotes(['600000.SH'], first.signal))
    await until(() => source.subscriptions.length === 1)
    source.push({ type: 'quote', symbol: '600000.SH', price: 1 })
    await until(() => a.batches.length === 1)
    expect(a.batches[0]).toEqual([{ type: 'quote', symbol: '600000.SH', price: 1 }])

    const second = new AbortController()
    const b = consume(service.quotes(['600000.SH', '000001.SZ'], second.signal))
    await until(() => a.ended)
    await until(() => source.subscriptions.length === 2)
    expect(source.connections).toBe(1)
    source.push({ type: 'quote', symbol: '000001.SZ', price: 3 })
    await until(() => b.batches.length === 1)
    expect(a.batches).toHaveLength(1)

    second.abort()
    await b.done
    expect(source.open.size).toBe(1)
    await until(() => source.open.size === 0, 2_000)
    // 行情源随身份下发，带登录头；连接期间两条流共用一次请求
    expect(sourceRequests()).toEqual([{ path: SOURCES_PATH, anonymous: false }])

    const third = new AbortController()
    const c = consume(service.quotes(['600000.SH'], third.signal))
    await until(() => source.connections === 2)
    expect(sourceRequests()).toHaveLength(2)
    third.abort()
    await c.done
  })

  it('未登录或取不到行情源时不请求、不建连，流开着直到取消', async () => {
    const source = await fakeSource()
    sources.push(source)
    const { service, account } = await harness(path => sourcesAnswer(source)(path))
    account.userId = null
    const controller = new AbortController()
    const run = consume(service.quotes(['600000.SH'], controller.signal))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(account.requests).toEqual([])
    expect(source.connections).toBe(0)
    expect(run.ended).toBe(false)
    controller.abort()
    await run.done
    expect(run.failure).toBeUndefined()
  })

  it('代码超出长度或数量上限时拒绝', async () => {
    const { service } = await harness()
    const signal = new AbortController().signal
    for (const symbols of [['x'.repeat(33)], Array.from({ length: 2001 }, (_, index) => String(index))]) {
      const run = consume(service.quotes(symbols, signal))
      await run.done
      expect(run.failure).toMatchObject({ code: 'ftai-market/invalid-argument' })
    }
  })
})

describe('行情 REST', () => {
  const signal = new AbortController().signal

  it('按资源拼路径，代码只做 URL 编码，不带登录头', async () => {
    const { service, account } = await harness(() => Response.json({ ok: 1 }))
    await expect(service.security('A/B.BJ', signal)).resolves.toEqual({ ok: 1 })
    await service.stockDetail('000001.SZ', signal)
    await service.stockDescription('000001.SZ', signal)
    await service.intraday('600519.SH', signal)
    await service.candlesticks('920000.BJ', { interval: 'Week', limit: 60, adjust: 'Forward' }, signal)
    await service.candlesticks('001285.SZ', { interval: 'Day', limit: 5, adjust: 'Backward' }, signal)
    await service.candlesticks('600519.SH', { interval: 'Minute', limit: 250, adjust: 'None', untilTsMillis: 2000, sinceTsMillis: 1000 }, signal)
    await service.securityList('000001.SZ', 'financial-reports', signal)
    await service.securityList('000300.SH', 'related', signal)
    await service.marketStatus(signal)
    await service.searchSecurities(' 茅台 ', 10, signal)
    expect(account.requests.map(request => request.path)).toEqual([
      '/api/v1/market/security/A%2FB.BJ/info',
      '/api/v1/ftshare/security/000001.SZ/detail',
      '/api/v1/ftshare/security/000001.SZ/description',
      '/api/v1/market/security/600519.SH/intraday',
      '/api/v1/market/security/920000.BJ/candlesticks?interval_unit=Week&limit=60&adjust_kind=Forward',
      '/api/v1/market/security/001285.SZ/candlesticks?interval_unit=Day&limit=5&adjust_kind=Backward',
      '/api/v1/market/security/600519.SH/candlesticks?interval_unit=Minute&limit=250&adjust_kind=None&since_ts_millis=1000&until_ts_millis=2000',
      '/api/v1/market/security/000001.SZ/financial-reports',
      '/api/v1/market/security/000300.SH/related?limit=20',
      '/api/v1/market/status',
      `/api/v1/market/security/search?${new URLSearchParams({ q: '茅台', limit: '10' }).toString()}`,
    ])
    expect(account.requests.every(request => request.anonymous)).toBe(true)
  })

  it('非 2xx 带状态码、不是 JSON、连不上各有各的码；参数不合格时不发请求', async () => {
    let answer: () => Response | Promise<Response> = () => Response.json({ msg: 'missing' }, { status: 404 })
    const { service, account } = await harness(() => answer())
    await expect(service.intraday('600519.SH', signal)).rejects.toMatchObject({ code: 'ftai-market/rejected', details: { status: 404 } })
    answer = () => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })
    await expect(service.marketStatus(signal)).rejects.toMatchObject({ code: 'ftai-market/invalid-response' })
    answer = () => Promise.reject(new Error('fetch failed'))
    await expect(service.marketStatus(signal)).rejects.toMatchObject({ code: 'ftai-market/unreachable' })

    const sent = account.requests.length
    for (const pending of [
      service.security('', signal),
      service.security('x'.repeat(33), signal),
      service.stockDetail('', signal),
      service.candlesticks('600519.SH', { interval: 'Day', limit: 0, adjust: 'Forward' }, signal),
      service.candlesticks('600519.SH', { interval: 'Day', limit: 5, adjust: 'Forward', sinceTsMillis: -1 }, signal),
      service.candlesticks('600519.SH', { interval: 'Day', limit: 5, adjust: 'Sideways' as 'Forward' }, signal),
      service.searchSecurities('  ', 10, signal),
      service.searchSecurities('a', 51, signal),
    ]) await expect(pending).rejects.toMatchObject({ code: 'ftai-market/invalid-argument' })
    expect(account.requests).toHaveLength(sent)
  })

  it('账号服务不在（停用、正在重启）时按不可达处理', async () => {
    const { service } = await harness(null)
    await expect(service.marketStatus(signal)).rejects.toMatchObject({ code: 'ftai-market/unreachable' })
  })
})

describe('响应缓存', () => {
  const signal = new AbortController().signal
  const PATH = '/api/v1/market/security/600519.SH/intraday'
  afterEach(() => { vi.useRealTimers() })

  it('max-age（减去 Age）内复用，过期后重新请求', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let version = 1
    const { service, account } = await harness(() => Response.json([{ price: String(version), ts_millis: 1 }], {
      headers: { 'cache-control': 'public, max-age=60', age: '10' },
    }))
    await expect(service.intraday('600519.SH', signal)).resolves.toEqual([{ price: '1', ts_millis: 1 }])
    version = 2
    vi.advanceTimersByTime(49_000)
    await expect(service.intraday('600519.SH', signal)).resolves.toEqual([{ price: '1', ts_millis: 1 }])
    vi.advanceTimersByTime(1_000)
    await expect(service.intraday('600519.SH', signal)).resolves.toEqual([{ price: '2', ts_millis: 1 }])
    expect(account.requests.map(request => request.path)).toEqual([PATH, PATH])
  })

  it('no-store、no-cache、private、没写 max-age 与非 2xx 都不缓存', async () => {
    let headers: Record<string, string> = {}
    let status = 200
    const { service, account } = await harness(() => Response.json({ close: '1' }, { status, headers }))
    for (const cacheControl of ['no-store', 'no-cache, max-age=60', 'private, max-age=60', 'public', 'max-age=0']) {
      headers = { 'cache-control': cacheControl }
      await service.marketStatus(signal)
      await service.marketStatus(signal)
    }
    status = 404
    headers = { 'cache-control': 'max-age=60' }
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(service.marketStatus(signal)).rejects.toMatchObject({ code: 'ftai-market/rejected' })
    }
    expect(account.requests).toHaveLength(12)
  })

  it('同一路径的并发调用共用一次请求；一个调用方取消不影响其余的，都取消了后来的调用重新请求', async () => {
    let respond: (() => void) | undefined
    const { service, account } = await harness(() => new Promise<Response>((resolve) => {
      respond = () => { resolve(Response.json([{ price: '9', ts_millis: 1 }])) }
    }))
    const first = new AbortController()
    const a = service.intraday('600519.SH', first.signal)
    const b = service.intraday('600519.SH', signal)
    await until(() => respond !== undefined)
    first.abort()
    await expect(a).rejects.toThrow()
    respond?.()
    await expect(b).resolves.toEqual([{ price: '9', ts_millis: 1 }])
    expect(account.requests).toHaveLength(1)

    respond = undefined
    const c = new AbortController()
    const d = new AbortController()
    const pending = [service.intraday('600519.SH', c.signal), service.intraday('600519.SH', d.signal)]
    await until(() => respond !== undefined)
    c.abort()
    d.abort()
    for (const call of pending) await expect(call).rejects.toThrow()
    // 中止后的下一次调用重新请求，不等那次已中止的
    service.intraday('600519.SH', signal).catch(() => {})
    await until(() => account.requests.length === 3)
  })
})

describe('并发上限', () => {
  it('同时在途至多 6 个，完成一个放进一个；排队时取消的不发请求', async () => {
    const pending: Array<() => void> = []
    const { service, account } = await harness(() => new Promise<Response>((resolve) => {
      pending.push(() => { resolve(Response.json([])) })
    }))
    const signal = new AbortController().signal
    const calls = Array.from({ length: 8 }, (_, index) => service.intraday(`60000${String(index)}.SH`, signal))
    const queued = new AbortController()
    const cancelled = service.intraday('000001.SZ', queued.signal)
    await until(() => account.requests.length === 6)
    queued.abort()
    await expect(cancelled).rejects.toThrow()
    pending.shift()?.()
    await until(() => account.requests.length === 7)
    for (let left = 7; left > 0; left--) {
      await until(() => pending.length > 0)
      pending.shift()?.()
    }
    await Promise.all(calls)
    expect(account.requests.map(request => request.path)).not.toContain('/api/v1/market/security/000001.SZ/intraday')
  })

  it('已经发出的请求中止不了：调用方都取消了也占着名额，宿主交回后才放进下一个', async () => {
    const pending: Array<() => void> = []
    const { service, account } = await harness(() => new Promise<Response>((resolve) => {
      pending.push(() => { resolve(Response.json([])) })
    }))
    const first = new AbortController()
    const cancelled = service.intraday('600000.SH', first.signal)
    const signal = new AbortController().signal
    const calls = Array.from({ length: 6 }, (_, index) => service.intraday(`60000${String(index + 1)}.SH`, signal))
    await until(() => account.requests.length === 6)
    first.abort()
    await expect(cancelled).rejects.toThrow()
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    expect(account.requests).toHaveLength(6)
    pending.shift()?.()
    await until(() => account.requests.length === 7)
    for (let left = 6; left > 0; left--) {
      await until(() => pending.length > 0)
      pending.shift()?.()
    }
    await Promise.all(calls)
  })
})

describe('占位行情', () => {
  const signal = new AbortController().signal
  const valid = { symbol: '600000.SH', close: '9.62', change: '-0.04', change_rate: -0.0041, prev_close: '9.66', ts_nanos: 1 }
  const placeholder = { symbol: '600000.SH', close: '0', change: '-9.62', change_rate: -1, prev_close: '9.62', ts_nanos: 2,
    change_rate_ytd: -1, change_rate_day5: -1 }

  it('close 为 0 的快照整份换成最近一份有效的，没有备份时按昨收显示', async () => {
    let answer: unknown = valid
    const { service } = await harness(() => Response.json(answer))
    await expect(service.security('600000.SH', signal)).resolves.toEqual(valid)
    answer = placeholder
    await expect(service.security('600000.SH', signal)).resolves.toEqual(valid)
    // 没有存过有效快照的标的（停牌股整天如此）显示昨收，而不是 0 与 -100%
    await expect(service.security('600002.SH', signal)).resolves.toEqual({
      ...placeholder, close: '9.62', change: '0', change_rate: 0, open: null, high: null, low: null,
      // 区间涨幅同样按现价 0 算成 -100%，一并置空
      change_rate_ytd: null, change_rate_day5: null, change_rate_day10: null, change_rate_day20: null, change_rate_day60: null,
    })
    // 昨收也无效时没有可显示的价格，原样交给界面
    answer = { ...placeholder, prev_close: null }
    await expect(service.security('600001.SH', signal)).resolves.toEqual(answer)
    answer = null
    await expect(service.security('600000.SH', signal)).resolves.toBeNull()
  })

  it('K 线丢掉 OHLC 为 0 或开收不在高低之间的那几根，分时丢掉价格为 0 的点', async () => {
    const candle = (open: string, high: string, low: string, close: string) => ({ open, high, low, close, volume: 1, turnover: '1' })
    const candles = [candle('9.6', '9.8', '9.5', '9.7'), candle('9.7', '9.9', '9.6', '9.8'), candle('0', '0', '0', '0'), candle('9.7', '9.6', '9.5', '9.8')]
    const { service } = await harness((path) => Response.json(path.endsWith('/intraday')
      ? [{ price: '9.6', ts_millis: 1 }, { price: '0', ts_millis: 2 }]
      : candles))
    await expect(service.candlesticks('600000.SH', { interval: 'Day', limit: 4, adjust: 'Forward' }, signal)).resolves.toEqual(candles.slice(0, 2))
    await expect(service.intraday('600000.SH', signal)).resolves.toEqual([{ price: '9.6', ts_millis: 1 }])
  })
})

function snapshot(overrides: Partial<StockCardSnapshotInput> = {}): StockCardSnapshotInput {
  return {
    turn: 1,
    cardId: 'card-1:600000.SH',
    cardIndex: 0,
    schemaVersion: 1,
    capturedAtMillis: 1_792_000_000_000,
    quoteUpdatedAtMillis: null,
    snapshot: { params: { symbol: '600000.SH' }, quote: { price: '10.5' } },
    ...overrides,
  }
}

function records(events: SessionEvent[]) {
  return events.flatMap((event) => {
    const record = pluginRecordOf(event)
    return record?.type === STOCK_CARD_RECORD ? [record.data] : []
  })
}

describe('行情卡片快照', () => {
  it('写进会话日志；同一轮同一张卡只写一次，别的卡、别的轮次照写', async () => {
    const { service, live } = await harness()
    const session = live('s1', 2)
    await service.putStockCardSnapshot('s1', snapshot())
    await service.putStockCardSnapshot('s1', snapshot({ snapshot: { quote: { price: '99' } } }))
    await service.putStockCardSnapshot('s1', snapshot({ cardId: 'card-2', cardIndex: 1 }))
    await service.putStockCardSnapshot('s1', snapshot({ turn: 2 }))
    // 并发写同一张卡也只写一次
    await Promise.all([service.putStockCardSnapshot('s1', snapshot({ cardId: 'card-3' })), service.putStockCardSnapshot('s1', snapshot({ cardId: 'card-3' }))])
    expect(records(session)).toEqual([
      snapshot(),
      snapshot({ cardId: 'card-2', cardIndex: 1 }),
      snapshot({ turn: 2 }),
      snapshot({ cardId: 'card-3' }),
    ])
  })

  it('按旧版规则校验；轮次不能超过会话当前的轮次；会话不在运行时拒绝', async () => {
    const { service, live } = await harness()
    const session = live('s1', 1)
    for (const bad of [
      { schemaVersion: 2 },
      { turn: 2 },
      { turn: 0 },
      { cardId: '' },
      { cardId: 'bad id' },
      { cardId: 'x'.repeat(513) },
      { cardIndex: 1025 },
      { cardIndex: -1 },
      { capturedAtMillis: 0 },
      { quoteUpdatedAtMillis: -1 },
      { snapshot: { blob: 'x'.repeat(1024 * 1024) } },
    ]) {
      await expect(service.putStockCardSnapshot('s1', snapshot(bad as Partial<StockCardSnapshotInput>)))
        .rejects.toMatchObject({ code: 'ftai-market/invalid-snapshot' })
    }
    expect(records(session)).toEqual([])
    await expect(service.putStockCardSnapshot('ghost', snapshot())).rejects.toMatchObject({ code: 'ftai-market/not-live' })
  })
})
