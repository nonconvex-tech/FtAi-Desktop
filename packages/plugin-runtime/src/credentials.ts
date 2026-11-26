/**
 * `ctx.credentials`（接口在 `@ftai/plugin-host-api`）在插件进程里的实现。隔离与允许都在宿主（crates/plugin-host 的 credentials.rs），
 * 这里只标明调用方插件、换回 0.12 的写法：
 *
 * - `modifyRecord`：宿主在存储的锁里读到记录后给一条 `current`，这里跑插件的 `mutate`，以 `commitRecord` 交回结论，再等 `settled`。
 *   `mutate` 抛错时撤下流，宿主什么也不写。
 * - `credentials/reference-updated`、`credentials/record-updated` 只发给读得到这一项的插件：不走 cordis 的全局广播，runner 接管这两个名字的
 *   `ctx.on`，按插件记下监听者（{@link CredentialUpdates}），每个在听的插件向宿主订阅一条只给它的流。别的插件听不到，`ctx.emit` 也造不出来。
 * @module
 */
import { Service, type Context } from 'cordis'
import type { CredentialInfo, CredentialKey, CredentialModifyFrame, CredentialProvider, CredentialRecord, CredentialRecordEntry, CredentialRecordInfo, CredentialRef, CredentialUpdate, ResolvedCredential } from '@ftai/plugin-host-api'
import type { PluginEvents } from './plugin-events.js'
import type { HostPort } from './services.js'

type ServiceClass = new (ctx: Context) => Service

/** 只发给读得到的插件的两个事件。 */
export const CREDENTIAL_EVENTS: ReadonlySet<string> = new Set(['credentials/reference-updated', 'credentials/record-updated'])

export function credentialsService(host: HostPort): ServiceClass {
  return class Credentials extends Service implements CredentialProvider {
    constructor(ctx: Context) {
      super(ctx, 'credentials')
    }

    private call(method: string, args: unknown[]): Promise<unknown> {
      return host.call('credentials', method, args, host.pluginOf(this.ctx))
    }

    async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
      return (await this.call('resolve', [ref]) as ResolvedCredential | null) ?? undefined
    }

    async describe(ref: CredentialRef): Promise<CredentialInfo> {
      return await this.call('describe', [ref]) as CredentialInfo
    }

    async set(ref: CredentialRef, value: string): Promise<void> {
      await this.call('set', [ref, value])
    }

    async unset(ref: CredentialRef): Promise<void> {
      await this.call('unset', [ref])
    }

    async readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
      return (await this.call('readRecord', [key]) as CredentialRecord | null) ?? undefined
    }

    async describeRecord(key: CredentialKey): Promise<CredentialRecordInfo> {
      return await this.call('describeRecord', [key]) as CredentialRecordInfo
    }

    async listRecords(): Promise<readonly CredentialRecordEntry[]> {
      return await this.call('listRecords', []) as CredentialRecordEntry[]
    }

    async modifyRecord(key: CredentialKey, mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>): Promise<CredentialRecord | undefined> {
      const plugin = host.pluginOf(this.ctx)
      const frames = (host.stream('credentials', 'modifyRecord', [key], plugin, undefined) as AsyncIterable<CredentialModifyFrame>)[Symbol.asyncIterator]()
      try {
        const current = await frames.next()
        if (current.done === true || current.value.kind !== 'current') throw new Error('credentials: the host did not read the record')
        // `mutate` 抛错时走 finally：撤下流，宿主那边的变更函数拿到取消，什么也不写
        const next = await mutate((current.value.record as CredentialRecord | null) ?? undefined)
        try {
          await host.call('credentials', 'commitRecord', [current.value.lease, next ?? null], plugin)
        } catch (error) {
          // 交回得太晚时租约已过期，宿主的流以真正的原因结束（`credentials/modify-timeout`）：先抛它
          await frames.next()
          throw error
        }
        const settled = await frames.next()
        if (settled.done === true || settled.value.kind !== 'settled') throw new Error('credentials: the host did not settle the record change')
        return (settled.value.record as CredentialRecord | null) ?? undefined
      } finally {
        await frames.return?.()
      }
    }

    async deleteRecord(key: CredentialKey): Promise<void> {
      await this.call('deleteRecord', [key])
    }
  }
}

type Listener = (...args: any[]) => unknown

/**
 * 两个凭据事件的监听：按插件记在 {@link PluginEvents} 里，插件有监听者时向宿主订阅 `credentials.updates`（宿主只给它读得到的），
 * 最后一个监听者撤销时退订。宿主的凭据服务不可用时不订阅，它（重新）可用时由 runner 调 {@link CredentialUpdates.resume} 补上。
 */
export class CredentialUpdates {
  /** 插件 → 它在听的监听者个数。 */
  private readonly listening = new Map<string, number>()
  /** 插件 → 订阅着的流。 */
  private readonly following = new Map<string, AbortController>()

  constructor(
    private readonly host: HostPort,
    private readonly events: PluginEvents,
    private readonly available: () => boolean,
  ) {}

  /** 返回撤销函数，由调用方挂在监听者的作用域上。 */
  listen(plugin: string, event: string, listener: Listener): () => void {
    const stop = this.events.listen(plugin, event, listener)
    this.listening.set(plugin, (this.listening.get(plugin) ?? 0) + 1)
    this.follow(plugin)
    let stopped = false
    return () => {
      if (stopped) return
      stopped = true
      stop()
      const left = (this.listening.get(plugin) ?? 1) - 1
      if (left > 0) {
        this.listening.set(plugin, left)
        return
      }
      this.listening.delete(plugin)
      this.following.get(plugin)?.abort()
      this.following.delete(plugin)
    }
  }

  /** 宿主的凭据服务（重新）可用了：给还在听、没有订阅着的插件订阅。 */
  resume(): void {
    for (const plugin of this.listening.keys()) this.follow(plugin)
  }

  private follow(plugin: string): void {
    if (this.following.has(plugin) || !this.available()) return
    const controller = new AbortController()
    this.following.set(plugin, controller)
    void (async () => {
      try {
        for await (const update of this.host.stream('credentials', 'updates', [], plugin, controller.signal) as AsyncIterable<CredentialUpdate>) {
          if (update.kind === 'reference') this.events.emit(plugin, 'credentials/reference-updated', update.reference)
          else this.events.emit(plugin, 'credentials/record-updated', update.key)
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error(`[plugin-runtime] credential updates for ${plugin} stopped:`, error)
      } finally {
        // 流断了（宿主的服务撤销）：等它重新可用时 `resume` 再订阅
        if (this.following.get(plugin) === controller) this.following.delete(plugin)
      }
    })()
  }
}
