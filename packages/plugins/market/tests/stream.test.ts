/**
 * 行情连接（照搬旧版主进程 market-stream 的行为）：只信给定的 CA；连上即订阅，只换代码时在同一条连接上重发订阅；
 * 合批时同一代码只留最新；连不上换下一个源；源或代码为空即断开；该走代理时在出网插件给的隧道上握手。
 */
import { connect, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { MarketStream, type StreamDeps } from '../src/stream.ts'
import type { JsonValue } from '../src/types.ts'
import { fakeSource, OTHER_CA, TRUSTED_CA, until, type FakeSource } from './helpers.ts'

const sources: FakeSource[] = []
const streams: MarketStream[] = []
afterEach(async () => {
  for (const stream of streams.splice(0)) stream.stop()
  for (const source of sources.splice(0)) await source.close()
})

function harness(tunnel: StreamDeps['tunnel'] = async () => undefined) {
  const logs: string[] = []
  const batches: JsonValue[][] = []
  const stream = new MarketStream({
    tunnel,
    log: (level, message) => { logs.push(`${level}: ${message}`) },
    timing: { flushMs: 50, retryDelaysMs: [20] },
  })
  streams.push(stream)
  return { stream, logs, batches, listener: (quotes: JsonValue[]) => { batches.push(quotes) } }
}

async function source(signedBy: 'trusted' | 'other' = 'trusted'): Promise<FakeSource> {
  const created = await fakeSource(signedBy)
  sources.push(created)
  return created
}

describe('行情连接', () => {
  it('连上即订阅；只换代码时同一条连接重发订阅；合批时同一代码只留最新', async () => {
    const live = await source()
    const h = harness()
    h.stream.update([{ id: 'a', url: live.url, caPem: TRUSTED_CA }], ['600000.SH'], h.listener)
    await until(() => live.subscriptions.length === 1)
    expect(live.subscriptions[0]).toEqual(['600000.SH'])

    live.push({ type: 'quote', symbol: '600000.SH', price: 1 })
    live.push({ type: 'quote', symbol: '600000.SH', price: 2 })
    live.push({ type: 'quote', symbol: '000001.SZ', price: 3 })
    live.push({ type: 'heartbeat' })
    await until(() => h.batches.length === 1)
    expect(h.batches[0]).toEqual([
      { type: 'quote', symbol: '600000.SH', price: 2 },
      { type: 'quote', symbol: '000001.SZ', price: 3 },
    ])

    h.stream.update([{ id: 'a', url: live.url, caPem: TRUSTED_CA }], ['600000.SH', '000001.SZ'], h.listener)
    await until(() => live.subscriptions.length === 2)
    expect(live.subscriptions[1]).toEqual(['600000.SH', '000001.SZ'])
    expect(live.connections).toBe(1)

    // 代码为空即断开
    h.stream.update([{ id: 'a', url: live.url, caPem: TRUSTED_CA }], [], h.listener)
    await until(() => live.open.size === 0)
  })

  it('只信给定的 CA：别的 CA 签的证书连不上，换下一个源', async () => {
    const untrusted = await source('other')
    const live = await source()
    const h = harness()
    h.stream.update([
      { id: 'bad', url: untrusted.url, caPem: TRUSTED_CA },
      { id: 'good', url: live.url, caPem: TRUSTED_CA },
    ], ['600000.SH'], h.listener)
    await until(() => live.subscriptions.length === 1)
    expect(untrusted.subscriptions).toEqual([])
    expect(h.logs.some(line => line.startsWith('warn: source bad'))).toBe(true)

    // 给的 CA 不是签发它的那张：同样连不上（不会退回系统根证书）
    const h2 = harness()
    h2.stream.update([{ id: 'wrong-ca', url: live.url, caPem: OTHER_CA }], ['600000.SH'], h2.listener)
    await until(() => h2.logs.some(line => line.startsWith('warn: source wrong-ca')))
    expect(live.subscriptions).toHaveLength(1)
  })

  it('该走代理时在隧道上握手（证书仍按目标主机校验）', async () => {
    const live = await source()
    const tunnelled: string[] = []
    const h = harness(async (url) => {
      tunnelled.push(url.host)
      // 测试里的「隧道」直接接到假行情源上
      return await new Promise<Socket>((resolve) => { const socket = connect(live.port, '127.0.0.1', () => { resolve(socket) }) })
    })
    h.stream.update([{ id: 'a', url: live.url, caPem: TRUSTED_CA }], ['600000.SH'], h.listener)
    await until(() => live.subscriptions.length === 1)
    expect(tunnelled).toEqual([`localhost:${String(live.port)}`])
  })

  it('隧道打不通：记日志并按退避重试', async () => {
    const live = await source()
    let attempts = 0
    const h = harness(async () => {
      attempts += 1
      if (attempts === 1) throw new Error('proxy refused the tunnel: HTTP 407')
      return undefined
    })
    h.stream.update([{ id: 'a', url: live.url, caPem: TRUSTED_CA }], ['600000.SH'], h.listener)
    await until(() => live.subscriptions.length === 1)
    expect(h.logs.some(line => line.includes('HTTP 407'))).toBe(true)
  })
})
