/**
 * `ctx.subagents`（接口在 `@ftai/plugin-host-api`）在插件进程里的实现。`startActivation` 的流先给这一段的标识，结算时给结局，
 * `result` 接在它上面；`dispose` 按这一段的标识调用，之后续上的不受影响。
 * @module
 */
import { Service, type Context } from 'cordis'
import {
  SubagentDepthError, SubagentError,
  type SubagentActivation, type SubagentActivationFrame, type SubagentActivationSpec, type SubagentCatalogEntry, type SubagentDescendantEntry,
  type SubagentInterruptAuthority, type SubagentResult, type SubagentRuntime, type SubagentSendMessageOptions, type UserContent,
} from '@ftai/plugin-host-api'
import { asAbort } from './agents.js'
import type { HostPort } from './services.js'

type ServiceClass = new (ctx: Context) => Service

/** 宿主的错误换成 0.12 的错误类：`SubagentError` 的错误码是大写的；宿主协议自己的失败（宿主断开、服务撤销）与会话的错误码原样抛出。 */
function translated(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code !== 'string') return error
  const message = error instanceof Error ? error.message : String(error)
  if (code === 'SUBAGENT_DEPTH') return new SubagentDepthError(message, { cause: error })
  return /^[A-Z][A-Z0-9_]*$/.test(code) ? new SubagentError(message, code, { cause: error }) : error
}

async function settle<T>(call: Promise<unknown>): Promise<T> {
  try {
    return await call as T
  } catch (error) {
    throw translated(error)
  }
}

export function subagentsService(host: HostPort): ServiceClass {
  return class Subagents extends Service implements SubagentRuntime {
    constructor(ctx: Context) {
      super(ctx, 'subagents')
    }

    async startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation> {
      const { signal, ...request } = spec
      signal.throwIfAborted()
      if ((spec.request as { outputSchema?: unknown }).outputSchema !== undefined) {
        throw new SubagentError('this host does not support the "outputSchema" capability', 'UNSUPPORTED_CAPABILITY')
      }
      const ctx = this.ctx
      const plugin = host.pluginOf(ctx)
      // `signal` 不接到流上：它只管建立之前，建立之后中止不能断了 `result`
      const frames = host.stream('subagents', 'startActivation', [request], plugin, undefined)[Symbol.asyncIterator]() as AsyncIterator<SubagentActivationFrame>
      const first = await settle<IteratorResult<SubagentActivationFrame>>(frames.next())
      if (first.done === true || first.value.kind !== 'started') throw new SubagentError('the subagent was not established', 'ACTIVATION_FAILED')
      const { childId, messageId, runId } = first.value
      let settled = false
      let disposed = false
      const dispose = (): Promise<void> => {
        disposed = true
        return settle(host.call('subagents', 'disposeActivation', [childId, runId], plugin))
      }
      const result = (async (): Promise<SubagentResult> => {
        try {
          const frame = await settle<IteratorResult<SubagentActivationFrame>>(frames.next())
          if (frame.done === true || frame.value.kind !== 'settled') throw new SubagentError('the subagent ended without a result', 'ACTIVATION_FAILED')
          return frame.value.result
        } finally {
          settled = true
          void frames.return?.()
        }
      })()
      // 没人等 `result` 时不算没接住的拒绝
      result.catch(() => {})
      // 句柄随调用方撤销（同 `ctx.agents.create` 的放手）。插件进程崩溃时不停子 agent：它属于父会话，结算后自己放开
      let release: () => unknown
      try {
        release = ctx.effect(() => async () => {
          if (!settled && !disposed) await dispose().catch((error: unknown) => { console.error(`[plugin-runtime] subagent ${childId}: dispose failed:`, error) })
        }, `subagents.startActivation(${childId})`)
      } catch (error) {
        // 等 `started` 期间调用方撤销了，挂不上：没人拿着这个子 agent，当场放开
        await dispose().catch(() => {})
        throw error
      }
      void result.catch(() => {}).finally(() => { void release() })
      // 建立期间中止了：建立已经发生，放开它，调用方拿到的是中止
      if (signal.aborted) {
        await dispose().catch(() => {})
        throw signal.reason
      }
      return Object.freeze({ childId, messageId, result, dispose })
    }

    async sendMessage(sender: string, target: string, content: UserContent[], options: SubagentSendMessageOptions): Promise<string> {
      options.signal.throwIfAborted()
      try {
        return await settle<string>(host.call('subagents', 'sendMessage', [sender, target, content], host.pluginOf(this.ctx), options.signal))
      } catch (error) {
        throw asAbort(error, options.signal)
      }
    }

    async interrupt(target: string, authority: SubagentInterruptAuthority): Promise<void> {
      await settle(host.call('subagents', 'interrupt', [target, authority], host.pluginOf(this.ctx)))
    }

    async listChildren(parent: string, signal?: AbortSignal): Promise<SubagentCatalogEntry[]> {
      signal?.throwIfAborted()
      return await settle(host.call('subagents', 'listChildren', [parent], host.pluginOf(this.ctx), signal))
    }

    async listDescendants(root: string, signal?: AbortSignal): Promise<SubagentDescendantEntry[]> {
      signal?.throwIfAborted()
      return await settle(host.call('subagents', 'listDescendants', [root], host.pluginOf(this.ctx), signal))
    }

    async waitForChildren(parent: string): Promise<boolean> {
      return await settle(host.call('subagents', 'waitForChildren', [parent], host.pluginOf(this.ctx)))
    }

    async list(): Promise<string[]> {
      return await settle(host.call('subagents', 'list', [], host.pluginOf(this.ctx)))
    }
  }
}
