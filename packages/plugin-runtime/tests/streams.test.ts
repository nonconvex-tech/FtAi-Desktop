import { describe, expect, it } from 'vitest'
import { HostStreams } from '../src/streams.ts'

/** 假宿主：记下请求与取消；`reply` 兑现或拒绝某个流的请求，`deliver` 送一条结果。 */
function fakeHost() {
  const cancelled: number[] = []
  const replies = new Map<number, { resolve: () => void; reject: (error: unknown) => void }>()
  const streams = new HostStreams((stream) => { cancelled.push(stream) })
  const send = (stream: number) => new Promise<unknown>((resolve, reject) => { replies.set(stream, { resolve: () => { resolve(null) }, reject }) })
  return { streams, send, replies, cancelled }
}

async function collect(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const items: unknown[] = []
  for await (const item of iterable) items.push(item)
  return items
}

describe('HostStreams', () => {
  it('yields delivered items in order and ends with the reply', async () => {
    const host = fakeHost()
    const collected = collect(host.streams.open(host.send))
    await Promise.resolve()
    host.streams.deliver(1, 'a')
    host.streams.deliver(1, 'b')
    // 别的流的结果与已结束的流的结果不混进来
    host.streams.deliver(2, 'other')
    host.replies.get(1)?.resolve()
    expect(await collected).toEqual(['a', 'b'])
    host.streams.deliver(1, 'late')
    expect(host.cancelled).toEqual([])
  })

  it('ends with the host error after the items sent before it', async () => {
    const host = fakeHost()
    const collected = collect(host.streams.open(host.send))
    await Promise.resolve()
    host.streams.deliver(1, 'a')
    host.replies.get(1)?.reject(new Error('boom'))
    await expect(collected).rejects.toThrow('boom')
    expect(host.cancelled).toEqual([])
  })

  it('cancels on the host when the caller stops early', async () => {
    const host = fakeHost()
    const items: unknown[] = []
    const reading = (async () => {
      for await (const item of host.streams.open(host.send)) {
        items.push(item)
        break
      }
    })()
    await Promise.resolve()
    host.streams.deliver(1, 'a')
    await reading
    expect(items).toEqual(['a'])
    expect(host.cancelled).toEqual([1])
    // 取消之后宿主的答复（cancelled）不会成为未处理的拒绝
    host.replies.get(1)?.reject(new Error('cancelled'))
  })

  it('ends with the abort reason and cancels on the host', async () => {
    const host = fakeHost()
    const controller = new AbortController()
    const collected = collect(host.streams.open(host.send, controller.signal))
    await Promise.resolve()
    host.streams.deliver(1, 'a')
    controller.abort(new Error('stopped'))
    await expect(collected).rejects.toThrow('stopped')
    expect(host.cancelled).toEqual([1])
  })

  it('does not ask the host when the signal is already aborted', async () => {
    const host = fakeHost()
    const controller = new AbortController()
    controller.abort(new Error('before'))
    await expect(collect(host.streams.open(host.send, controller.signal))).rejects.toThrow('before')
    expect(host.replies.size).toBe(0)
    expect(host.cancelled).toEqual([])
  })
})
