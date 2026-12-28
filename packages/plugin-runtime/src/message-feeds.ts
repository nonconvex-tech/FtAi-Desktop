/**
 * `ctx.messageFeeds`（接口在 `@ftai/plugin-host-api`）在插件进程里的实现：来源的说明登记到宿主，`poll`、`since` 与选项的候选留在
 * 本进程，宿主经回调来问。
 * @module
 */
import { Service, type Context } from 'cordis'
import type { HostRegistrationHandle, MessageFeed, MessageFeedCall, MessageFeedDeclaration, MessageFeedsService } from '@ftai/plugin-host-api'
import { handleOf } from './capability-services.js'
import type { ServiceClass } from './host-services.js'
import type { HostPort, RegisteredOnHost } from './services.js'

/** 登记到宿主的说明。其余字段原样带上，由收来源的插件整理；选项里的函数带不过去，没有候选可取的选项不登记。 */
function declarationOf(feed: MessageFeed): MessageFeedDeclaration {
  const options = (Array.isArray(feed.options) ? feed.options : []).filter((option) => typeof option?.choices === 'function')
  return {
    id: String(feed.id),
    rewindable: typeof feed.since === 'function',
    info: {
      name: feed.name,
      provider: feed.provider,
      threadIsTask: feed.threadIsTask,
      options: options.map(({ key, kind, title, description }) => ({ key, kind, title, description })),
      tools: feed.tools,
      hint: feed.hint,
    },
  }
}

async function answer(feed: MessageFeed, call: MessageFeedCall, signal: AbortSignal): Promise<unknown> {
  switch (call.type) {
    case 'poll': return await feed.poll(call.cursor, signal, call.options as Record<string, string[]>)
    case 'since': return await feed.since?.(call.at)
    case 'choices': return await feed.options?.find((option) => option?.key === call.key)?.choices(signal)
  }
}

export function messageFeedsService(host: HostPort): ServiceClass {
  return class MessageFeeds extends Service implements MessageFeedsService {
    constructor(ctx: Context) {
      super(ctx, 'messageFeeds')
    }

    register(feed: MessageFeed): HostRegistrationHandle {
      if (typeof feed?.poll !== 'function') throw new TypeError(`feed ${String(feed?.id)} has no poll`)
      let registration!: RegisteredOnHost
      const dispose = this.ctx.effect(() => {
        registration = host.register('messageFeeds', 'register', [declarationOf(feed)], host.pluginOf(this.ctx), (call, signal) => answer(feed, call as MessageFeedCall, signal))
        return registration
      }, 'messageFeeds.register')
      return handleOf(dispose, registration)
    }
  }
}
