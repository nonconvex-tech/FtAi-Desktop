import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import type { HostRegistrationHandle, MessageFeed, MessageFeedCall } from '@ftai/plugin-host-api'
import { messageFeedsService } from '../src/message-feeds.ts'
import type { HostPort } from '../src/services.ts'

/** 装上服务，返回登记时交给宿主的说明与宿主能调用的回调。 */
async function register(feed: MessageFeed) {
  let declaration: unknown
  let ask!: (call: MessageFeedCall) => unknown
  let disposed = 0
  const host = {
    register: (_service: string, _method: string, [declared]: unknown[], _plugin: unknown, callback: (input: unknown, signal: AbortSignal) => unknown) => {
      // 过线之后只剩 JSON
      declaration = JSON.parse(JSON.stringify(declared))
      ask = call => callback(call, new AbortController().signal)
      return Object.assign(() => { disposed += 1 }, { ready: Promise.resolve() })
    },
    pluginOf: () => 'demo',
  } as unknown as HostPort
  const root = new Context()
  await root.plugin(messageFeedsService(host))
  let handle!: HostRegistrationHandle
  await root.plugin({ name: 'demo', inject: ['messageFeeds'], apply: (ctx: Context) => { handle = ctx.messageFeeds.register(feed) } })
  return { declaration, ask, handle, disposed: () => disposed }
}

describe('messageFeeds', () => {
  it('说明登记到宿主，读取与候选回到来源', async () => {
    const title = { 'zh-CN': '群', 'en-US': 'Groups' }
    const { declaration, ask, handle, disposed } = await register({
      id: 'mail',
      name: 'Mail',
      threadIsTask: true,
      tools: ['mail_search'],
      options: [
        { key: 'groups', kind: 'multi-select', title, choices: async () => [{ id: 'g1', label: 'G1' }] },
        { key: 'broken', kind: 'multi-select', title } as never,
      ],
      poll: async (cursor, _signal, options) => ({ events: [], cursor: { cursor, options } }),
      since: at => at / 1000,
    })
    expect(declaration).toEqual({
      id: 'mail',
      rewindable: true,
      info: { name: 'Mail', threadIsTask: true, tools: ['mail_search'], options: [{ key: 'groups', kind: 'multi-select', title }] },
    })
    expect(await ask({ type: 'poll', cursor: 1, options: { groups: ['g1'] } })).toEqual({ events: [], cursor: { cursor: 1, options: { groups: ['g1'] } } })
    expect(await ask({ type: 'since', at: 5000 })).toBe(5)
    expect(await ask({ type: 'choices', key: 'groups' })).toEqual([{ id: 'g1', label: 'G1' }])
    await handle.ready
    handle()
    expect(disposed()).toBe(1)
  })

  it('没有 poll 的当场报错', async () => {
    await expect(register({ id: 'mail', name: 'Mail', threadIsTask: false } as never)).rejects.toThrow(TypeError)
  })
})
