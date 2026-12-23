/** 服务层（编译产物，含 @Remote 装饰器），账号服务用替身：路径、方法、查询参数与请求体，带登录身份，参数校验，失败的归类。 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from 'cordis'
import FtaiWatchlist from '../lib/index.js'
import { storageServices } from '../../../plugin-runtime/src/storage.ts'

let current: Context | undefined
const homes = new Set<string>()
afterEach(async () => {
  await current?.fiber.dispose()
  current = undefined
  for (const home of homes) rmSync(home, { recursive: true, force: true })
  homes.clear()
})

/** 账号服务的替身：记下经它发的请求，按 `answer` 作答（转成宿主答复的 `{ status, body }`）；`userId` 为 null 时是未登录。 */
interface FakeAccount {
  userId: string | null
  requests: Array<{ path: string; method: string; anonymous: boolean; body?: unknown }>
  answer(path: string): Response | Promise<Response>
}

/** @param answer - 账号服务的作答；为 null 时不提供账号服务。 */
async function harness(answer: FakeAccount['answer'] | null, home = mkdtempSync(join(tmpdir(), 'ftai-watchlist-'))) {
  const ctx = current = new Context()
  homes.add(home)
  const { storageDomain } = storageServices({
    pluginOf: (ctx) => ctx.fiber.runtime === null ? undefined : 'watchlist',
    dataDirOf: () => home,
    emit: () => {},
  })
  await ctx.plugin(storageDomain)
  const account: FakeAccount = { userId: 'u1', requests: [], answer: answer ?? (() => Response.json(null)) }
  if (answer !== null) {
    await ctx.plugin(class extends Service {
      constructor(ctx: Context) {
        super(ctx, 'ftaiAccount')
      }

      async currentUserId() {
        return account.userId
      }

      async request(path: string, init: { method?: string; anonymous?: boolean; body?: unknown }) {
        account.requests.push({ path, method: init.method ?? 'GET', anonymous: init.anonymous === true, body: init.body })
        const response = await account.answer(path)
        return { status: response.status, body: await response.text() }
      }
    })
  }
  await ctx.plugin(FtaiWatchlist)
  return { service: ctx.ftaiWatchlist, account, home }
}

const signal = new AbortController().signal

describe('自选', () => {
  it('以登录身份取带详细行情的列表，原样返回 JSON', async () => {
    const payload = [{ symbol: '600519.SH', pinned: false }]
    const { service, account } = await harness(() => Response.json(payload))
    expect(await service.list(['cn'], signal)).toEqual(payload)
    expect(account.requests).toEqual([{ path: '/api/v1/watchlist?detail=true&markets=cn', method: 'GET', anonymous: false }])
  })

  it('close 为 0 的占位行整行换成该标的最近一份有效的，置顶取这次的，没有备份或 close 为 null 时原样返回', async () => {
    const valid = { symbol: '600000.SH', pinned: false, close: '9.62', change_rate: -0.0041, change: '-0.04', ts_nanos: 1 }
    const placeholder = { symbol: '600000.SH', pinned: true, close: '0', change_rate: -1, change: '-9.62', ts_nanos: 2 }
    const unseen = { symbol: '000001.SZ', pinned: false, close: '0', change_rate: -1, ts_nanos: 2 }
    const missing = { symbol: '830799.BJ', pinned: false, close: null, change_rate: null }
    let payload: unknown[] = [valid, missing]
    const { service } = await harness(() => Response.json(payload))
    expect(await service.list(['cn'], signal)).toEqual([valid, missing])
    payload = [placeholder, unseen, missing]
    expect(await service.list(['cn'], signal)).toEqual([{ ...valid, pinned: true }, unseen, missing])
  })

  it('加减自选按代码拼路径，代码经过编码；空、过长与点段不发请求', async () => {
    const { service, account } = await harness(() => new Response(null, { status: 204 }))
    await service.addSymbol('600519.SH', signal)
    await service.removeSymbol('A/B.BJ', signal)
    expect(account.requests).toEqual([
      { path: '/api/v1/watchlist/600519.SH', method: 'POST', anonymous: false },
      { path: '/api/v1/watchlist/A%2FB.BJ', method: 'DELETE', anonymous: false },
    ])
    for (const symbol of ['', '..', '.', 'x'.repeat(33)]) {
      await expect(service.addSymbol(symbol, signal)).rejects.toMatchObject({ code: 'ftai-watchlist/invalid-argument' })
    }
    expect(account.requests).toHaveLength(2)
  })

  it('资讯按代码与游标分页，第一页不带游标', async () => {
    const { service, account } = await harness(() => Response.json([]))
    expect(await service.newsFeed('600519.SH', null, signal)).toEqual([])
    await service.newsFeed('600519.SH', 'c&1', signal)
    expect(account.requests.map((request) => request.path)).toEqual([
      '/api/v1/feed?limit=20&category=news_summary&symbol=600519.SH',
      '/api/v1/feed?limit=20&category=news_summary&symbol=600519.SH&cursor=c%261',
    ])
  })

  it('未登录时不发请求；401 同样算未登录', async () => {
    const signedOut = await harness(() => Response.json([]))
    signedOut.account.userId = null
    await expect(signedOut.service.list(['cn'], signal)).rejects.toMatchObject({ code: 'ftai-watchlist/signed-out' })
    await expect(signedOut.service.addSymbol('600519.SH', signal)).rejects.toMatchObject({ code: 'ftai-watchlist/signed-out' })
    expect(signedOut.account.requests).toEqual([])
    await current?.fiber.dispose()

    const rejected = await harness(() => new Response('', { status: 401 }))
    await expect(rejected.service.newsFeed('600519.SH', null, signal)).rejects.toMatchObject({ code: 'ftai-watchlist/signed-out' })
  })

  it('其他非 2xx、不是 JSON、请求失败与账号插件不在都算不可用', async () => {
    const answers: Array<FakeAccount['answer'] | null> = [
      () => new Response('', { status: 502 }),
      () => new Response('<html>gateway</html>', { status: 200 }),
      () => { throw new Error('timeout') },
      null,
    ]
    for (const answer of answers) {
      const { service } = await harness(answer)
      await expect(service.list(['cn'], signal)).rejects.toMatchObject({ code: 'ftai-watchlist/unavailable' })
      await current?.fiber.dispose()
    }
  })
})

it('画线无需账号，覆盖写按顺序生效，重开宿主后按标的恢复', async () => {
  const line = (price: number) => [{
    id: 'line', tool: 'horizontalLine' as const, locked: false,
    points: [{ timeMillis: 1, price }],
  }]
  const { service, home } = await harness(null)
  await Promise.all([
    service.saveDrawings('600519.SH', line(20)),
    service.saveDrawings('600519.SH', line(21)),
  ])
  await expect(service.saveDrawings('600519.SH', line(Infinity)))
    .rejects.toMatchObject({ code: 'ftai-watchlist/invalid-argument' })
  await current?.fiber.dispose()
  const reopened = await harness(null, home)
  expect(await reopened.service.drawings('600519.SH')).toEqual(line(21))
  expect(await reopened.service.drawings('600000.SH')).toEqual([])
})
