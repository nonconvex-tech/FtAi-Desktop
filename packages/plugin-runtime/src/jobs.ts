/**
 * `ctx.jobs`（接口在 `@ftai/plugin-host-api`）在插件进程里的实现。工作跑在这里，宿主登记任务、发控制信号，协议见
 * apps/rust-host/crates/agent/src/jobs/api.rs：`start` 的流给 id 与取消，`commit` 之后任务可见，写入与结局是调用。
 *
 * 写入发出去不等答复：宿主按到达顺序就地生效，`append` 之后紧跟的 `finish` 不会丢掉那段输出。
 * @module
 */
import { Service, type Context } from 'cordis'
import type {
  JobControl, JobEvent, JobEventFilter, JobEventListener, JobEvents, JobHandle, JobHooks, JobId, JobOutcome, JobOutputRead, JobOutputSource,
  JobRead, JobRegistry, JobSpec, JobView, KillOutcome,
} from '@ftai/plugin-host-api'
import type { HostPort } from './services.js'

type ServiceClass = new (ctx: Context) => Service

/** 从输出来源拉取的间隔（同宿主的注册表与 0.12）。 */
const PUMP_POLL_MS = 150
/** 插件撤销时等生产方停下的上限：等不到时任务按失败结束，撤销不能被一个不响应的生产方卡住。 */
const TEARDOWN_GRACE_MS = 5000
const DISPOSED_REASON = 'plugin disposed'

function terminal(view: JobView): boolean {
  return view.status === 'completed' || view.status === 'killed' || view.status === 'failed'
}

function warn(id: string, what: string, error: unknown): void {
  console.error(`[plugin-runtime] job ${id}: ${what}:`, error)
}

/** 定时把来源读进任务的输出（同 0.12 的 startPump）；`until` 之后再读最后一次。读抛错的来源到此为止，任务照常跑到结束。 */
function startPump(id: string, sources: readonly JobOutputSource[], handle: JobHandle, spill: (paths: (string | null)[]) => void, until: Promise<unknown>): Promise<void> {
  const states = sources.map((source) => ({ source, cursor: 0, failed: false, spill: null as string | null }))
  let reported = JSON.stringify(states.map((state) => state.spill))
  const drain = (): void => {
    for (const state of states) {
      if (state.failed) continue
      try {
        const read = state.source.read(state.cursor)
        state.cursor = read.nextOffset
        state.spill = read.spillPath ?? null
        if (read.text === '') continue
        handle.append(read.text, {
          ...state.source.channel === undefined ? {} : { channel: state.source.channel },
          ...read.lossy ? { gapBefore: true } : {},
        })
      } catch (error) {
        state.failed = true
        warn(id, 'output source failed; its stream stops here', error)
      }
    }
    const paths = states.map((state) => state.spill)
    const encoded = JSON.stringify(paths)
    if (encoded !== reported) {
      reported = encoded
      spill(paths)
    }
  }
  return (async () => {
    let settled = false
    let wake: (() => void) | undefined
    const finish = (): void => {
      settled = true
      wake?.()
    }
    void until.then(finish, finish)
    while (!settled) {
      drain()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, PUMP_POLL_MS)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
    drain()
  })()
}

/**
 * `agent.ctx` 上的订阅按 agent 过滤（`{ owners: 'scope' }`）。
 * @param agentOf - 调用者是 `agent.ctx` 时给出 agent id。
 */
export function jobsService(host: HostPort, agentOf: (ctx: Context) => string | undefined): ServiceClass {
  return class Jobs extends Service implements JobRegistry {
    constructor(ctx: Context) {
      super(ctx, 'jobs')
    }

    /** 绑定访问它的上下文（同 0.12）：订阅是那个上下文的 effect，撤销时退订。 */
    get events(): JobEvents {
      const ctx = this.ctx
      return {
        subscribe: (filter: JobEventFilter, listener: JobEventListener) => ctx.effect(() => {
          const owner = 'owner' in filter ? filter.owner : filter.owners === 'scope' ? agentOf(ctx) : undefined
          const stop = new AbortController()
          // 第一次 next() 同步发出请求：之后发出的 `start` 的事件都收得到
          const frames = host.stream('jobs', 'events', [owner ?? null], host.pluginOf(ctx), stop.signal)
          void (async () => {
            for await (const event of frames) {
              try {
                listener(event as JobEvent)
              } catch (error) {
                console.error('[plugin-runtime] job event listener failed:', error)
              }
            }
          })().catch((error: unknown) => {
            if (!stop.signal.aborted) console.error('[plugin-runtime] job events ended:', error)
          })
          return () => { stop.abort() }
        }, 'jobs.events.subscribe()'),
      }
    }

    async start(spec: JobSpec): Promise<JobId> {
      const ctx = this.ctx
      const plugin = host.pluginOf(ctx)
      const stop = new AbortController()
      const declaration = {
        kind: spec.kind,
        label: spec.label,
        ...spec.owner === undefined ? {} : { owner: spec.owner },
        ...spec.outputLimitBytes === undefined ? {} : { outputLimitBytes: spec.outputLimitBytes },
      }
      const frames = host.stream('jobs', 'start', [declaration], plugin, stop.signal)[Symbol.asyncIterator]() as AsyncIterator<JobControl>
      const first = await frames.next()
      if (first.done === true || first.value.kind !== 'started') throw new Error('jobs.start ended without an id')
      const id = first.value.id
      const send = (method: string, args: unknown[]): void => {
        void host.call('jobs', method, args, plugin).catch((error: unknown) => { warn(id, `${method} failed`, error) })
      }
      const handle: JobHandle = {
        id,
        append: (text, options) => { send('append', [id, text, options ?? null]) },
        updateProgress: (line) => { send('updateProgress', [id, line]) },
      }
      let hooks: JobHooks
      try {
        hooks = spec.run(handle)
        // `run` 写成 async 时拿不到钩子：当作抛错，什么也不留
        if (typeof hooks?.cancel !== 'function' || typeof hooks?.done?.then !== 'function') throw new TypeError('JobSpec.run must synchronously return { cancel, done }')
      } catch (error) {
        // 还没 commit：丢掉流，宿主什么也不留
        stop.abort()
        await frames.return?.()
        throw error
      }
      const cancel = (reason: string | undefined): void => {
        try {
          hooks.cancel(reason)
        } catch (error) {
          // 跨进程后抛不回发起停止的一方：记日志，任务留在停止中，等生产方给结局或插件撤销
          warn(id, 'cancel threw', error)
        }
      }
      // 结局只给一次：生产方的，或撤销时等不到生产方的
      let finished = false
      let stopPump = (): void => {}
      const pumpStopped = new Promise<void>((resolve) => { stopPump = resolve })
      const finish = (outcome: JobOutcome): void => {
        if (finished) return
        finished = true
        stopPump()
        // 结局不合法（不是终态、不是对象）时宿主拒绝：按失败结束，任务不能一直占着名额、挡着归档
        void host.call('jobs', 'finish', [id, outcome ?? null], plugin).catch((error: unknown) => {
          warn(id, 'finish rejected', error)
          void host.call('jobs', 'finish', [id, { status: 'failed', detail: 'the job finished with an invalid outcome' }], plugin).catch((again: unknown) => { warn(id, 'finish failed', again) })
        })
      }
      // 到 `commit` 发出为止都在同一个同步段里：结局与撤销都排在它后面，宿主收到的顺序就是这里的顺序
      const produced = hooks.done.then(
        (outcome) => outcome,
        (error: unknown): JobOutcome => ({ status: 'failed', detail: String(error) }),
      )
      const pumped = spec.output === undefined || spec.output.length === 0
        ? Promise.resolve()
        : startPump(id, spec.output, handle, (paths) => { send('reportSpill', [id, paths]) }, Promise.race([produced, pumpStopped]))
      const settled = produced.then(async (outcome) => {
        await pumped
        finish(outcome)
      })
      // 插件撤销：请生产方停下，等它给结局，等不到时按失败结束。走宿主的 kill：状态转入停止中，结束的说明带上原因，这个会话的模型也知道
      let release: () => unknown
      try {
        release = ctx.effect(() => async () => {
          if (finished) return
          await host.call('jobs', 'kill', [id, spec.owner ?? null, DISPOSED_REASON], plugin).catch((error: unknown) => { warn(id, 'kill failed', error) })
          let timer: ReturnType<typeof setTimeout> | undefined
          await Promise.race([settled, new Promise<void>((resolve) => { timer = setTimeout(resolve, TEARDOWN_GRACE_MS) })])
          clearTimeout(timer)
          finish({ status: 'failed', detail: `${DISPOSED_REASON} before the job stopped; its work may still be running` })
        }, `jobs.start(${id})`)
      } catch (error) {
        // 调用方正在撤销，挂不上：还没 commit，停下工作、丢掉流，宿主什么也不留
        cancel(DISPOSED_REASON)
        stop.abort()
        await frames.return?.()
        throw error
      }
      const committed = host.call('jobs', 'commit', [id], plugin)
      // 流的生命就是生产方的生命：任务结束时宿主结束它。取消可能先于 `commit` 的答复到，这时钩子已经在了
      void (async () => {
        try {
          for (;;) {
            const frame = await frames.next()
            if (frame.done === true) return
            if (frame.value.kind === 'cancel') cancel(frame.value.reason)
          }
        } catch (error) {
          if (!stop.signal.aborted) warn(id, 'control stream ended', error)
        } finally {
          finished = true
          void release()
        }
      })()
      try {
        await committed
      } catch (error) {
        cancel(DISPOSED_REASON)
        stop.abort()
        throw error
      }
      return id
    }

    async list(caller?: string): Promise<JobView[]> {
      return await host.call('jobs', 'list', [caller ?? null], host.pluginOf(this.ctx)) as JobView[]
    }

    async get(id: JobId, caller?: string): Promise<JobView> {
      return await host.call('jobs', 'get', [id, caller ?? null], host.pluginOf(this.ctx)) as JobView
    }

    async read(id: JobId, caller?: string): Promise<JobRead> {
      return await host.call('jobs', 'read', [id, caller ?? null], host.pluginOf(this.ctx)) as JobRead
    }

    async readAt(id: JobId, from: number, caller?: string): Promise<JobOutputRead> {
      if (!Number.isSafeInteger(from) || from < 0) throw new Error(`invalid output read offset: expected a non-negative safe integer, got ${JSON.stringify(from)}`)
      return await host.call('jobs', 'readAt', [id, from, caller ?? null], host.pluginOf(this.ctx)) as JobOutputRead
    }

    async kill(id: JobId, caller?: string, reason?: string): Promise<KillOutcome> {
      return await host.call('jobs', 'kill', [id, caller ?? null, reason ?? null], host.pluginOf(this.ctx)) as KillOutcome
    }

    /** 同 0.12：中止只在任务还在跑时报错，已经结束时给终态的快照。 */
    async wait(id: JobId, timeoutMs: number, caller?: string, signal?: AbortSignal): Promise<JobView> {
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`invalid wait timeout: expected a positive number of milliseconds, got ${JSON.stringify(timeoutMs)}`)
      const plugin = host.pluginOf(this.ctx)
      if (signal?.aborted === true) {
        const view = await this.get(id, caller)
        if (terminal(view)) return view
        throw new Error('wait aborted')
      }
      try {
        return await host.call('jobs', 'wait', [id, timeoutMs, caller ?? null], plugin, signal) as JobView
      } catch (error) {
        // 中止时宿主丢掉这次调用并答复 `cancelled`
        if ((error as { code?: unknown } | null)?.code === 'cancelled') throw new Error('wait aborted', { cause: error })
        throw error
      }
    }

    async remove(id: JobId, caller?: string): Promise<void> {
      await host.call('jobs', 'remove', [id, caller ?? null], host.pluginOf(this.ctx))
    }
  }
}
