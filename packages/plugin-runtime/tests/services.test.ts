import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import { proxyService, type HostPort } from '../src/services.ts'

/** 记下代理发给宿主的调用与注册。 */
function fakeHost(): HostPort & { calls: unknown[][]; registrations: unknown[][]; streams: unknown[][]; disposed: number } {
  const fake = {
    calls: [] as unknown[][],
    registrations: [] as unknown[][],
    streams: [] as unknown[][],
    disposed: 0,
    call(service: string, method: string, args: unknown[], plugin: string | undefined) {
      fake.calls.push([service, method, args, plugin])
      return Promise.resolve(`${method}:${args.join(',')}`)
    },
    register(service: string, method: string, args: unknown[], plugin: string | undefined, callback: ((input: unknown) => unknown) | undefined) {
      fake.registrations.push([service, method, args, plugin, callback?.('ping')])
      return () => { fake.disposed++ }
    },
    async *stream(service: string, method: string, args: unknown[], plugin: string | undefined, signal: AbortSignal | undefined) {
      fake.streams.push([service, method, args, plugin, signal])
      yield* args
    },
    pluginOf: (ctx: Context) => ctx.fiber.name,
  }
  return fake
}

describe('proxyService', () => {
  it('turns table methods into host calls and scoped registrations', async () => {
    const root = new Context()
    const host = fakeHost()
    root.plugin(proxyService('demo', { get: 'call', watch: 'register', follow: 'stream' }, host))
    let result: unknown
    const followed: unknown[] = []
    const signal = new AbortController().signal
    const fiber = root.plugin({
      name: 'consumer',
      inject: ['demo'],
      async apply(ctx: Context) {
        const demo = (ctx as unknown as {
          demo: { get(...args: unknown[]): Promise<unknown>; watch(...args: unknown[]): () => void; follow(...args: unknown[]): AsyncIterable<unknown> }
        }).demo
        result = await demo.get(1, 2)
        demo.watch('topic', (input: unknown) => `pong:${String(input)}`)
        for await (const item of demo.follow('a', 'b', signal)) followed.push(item)
        for await (const item of demo.follow('c')) followed.push(item)
      },
    })
    await fiber
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(result).toBe('get:1,2')
    expect(host.calls).toEqual([['demo', 'get', [1, 2], 'consumer']])
    // 最后一个函数参数是回调，不作为参数发给宿主
    expect(host.registrations).toEqual([['demo', 'watch', ['topic'], 'consumer', 'pong:ping']])
    // 最后一个参数是取消信号时不作为参数发给宿主
    expect(followed).toEqual(['a', 'b', 'c'])
    expect(host.streams).toEqual([['demo', 'follow', ['a', 'b'], 'consumer', signal], ['demo', 'follow', ['c'], 'consumer', undefined]])

    // 注册挂在调用者的作用域上：插件撤销时随之撤销
    await fiber.dispose()
    expect(host.disposed).toBe(1)
  })
})
