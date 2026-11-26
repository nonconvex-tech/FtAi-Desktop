/**
 * 后台任务的接口（0.12 的 `ctx.jobs`）。注册表在宿主上，工作跑在插件进程里：`run` 拿到的写入是同步的，发出去不等答复；读取要跨进程，
 * 都变成 Promise。快照与事件的类型由扩展点表生成（generated.ts）。
 * @module @ftai/plugin-host-api/jobs
 */
import type { JobAppendOptions, JobChannel, JobEvent, JobOutcome, JobOutputRead, JobRead, JobView, KillOutcome } from './generated.ts'

/** 同 0.12：任务 id（`<kind>-N`）是字符串，不是品牌类型。 */
export type JobId = string

/** 同 0.12：生产方种类的表，插件以模块扩充声明自己的；注册表只把它当 id 的前缀。 */
export interface JobKindMap {
  bash: 'bash'
}

export type JobKind = JobKindMap[keyof JobKindMap]

/** 从 {@link JobOutputSource} 读一次。 */
export interface JobSourceRead {
  /** 这次的文本（`lossy` 时是留着的整个尾部）。 */
  readonly text: string
  /** 下次从哪里接着读。 */
  readonly nextOffset: number
  /** 请求的位置已滑出来源留着的窗口。 */
  readonly lossy: boolean
  /** 存着完整输出的文件。每次都报，后面一次不带即撤回。 */
  readonly spillPath?: string
}

/** 定时拉取的输出来源（同 0.12），在插件进程里每 150 毫秒读一次；生产方结束后再读最后一次。读抛错时这个来源到此为止。 */
export interface JobOutputSource {
  readonly channel?: JobChannel
  read(fromByte: number): JobSourceRead
}

/** 生产方的一面，交给 {@link JobSpec.run}。都是同步的：发给宿主不等答复，按调用的顺序生效，结束之后的写入丢掉。 */
export interface JobHandle {
  readonly id: JobId
  /** 追加一段输出；空的丢掉。 */
  append(text: string, options?: JobAppendOptions): void
  /** 换掉进度行；结束时清掉。 */
  updateProgress(line: string): void
}

/** 宿主控制与观察工作的钩子。 */
export interface JobHooks {
  /** 请求停下：可以重复调用，最终让 {@link done} 兑现。 */
  cancel(reason?: string): void
  /** 释放完资源后给出结局。拒绝算作 `failed`。 */
  done: Promise<JobOutcome>
}

/** `ctx.jobs.start` 的参数（同 0.12 的 `JobSpec`）。 */
export interface JobSpec {
  /** 种类，也是 id 的前缀。 */
  kind: JobKind
  /** 给模型看的一行。 */
  label: string
  /** 归属的会话 id：只有这个会话读得到、停得了，结束时通知它的模型，归档它时停下。不给时任何调用方都看得到。 */
  owner?: string
  /** 交给模型的一次读取与结束通知的字节上限；观察者不受限。 */
  outputLimitBytes?: number
  output?: readonly JobOutputSource[]
  /** 在插件进程里起工作，同步交回钩子。抛错时什么也不留。 */
  run(job: JobHandle): JobHooks
}

/** 订阅谁的事件（同 0.12）：`{ owner }` 是这个会话的与不归属会话的；`{ owners: 'scope' }` 在 `agent.ctx` 上是这个 agent 的，否则同 `all`。 */
export type JobEventFilter =
  | { readonly owner: string }
  | { readonly owners: 'all' | 'scope' }

export type JobEventListener = (event: JobEvent) => void

export interface JobEvents {
  /** 订阅，随调用者撤销。监听者抛错只记日志。 */
  subscribe(filter: JobEventFilter, listener: JobEventListener): () => void
}

/**
 * 同 0.12 的 `ctx.jobs`（`JobRegistry`）。`caller` 是读取方的会话 id：归属会话的任务只有那个会话读得到，不给 `caller` 时只看得到不归属会话的。
 * 形状有变：跨进程后都返回 Promise。
 */
export interface JobRegistry {
  readonly events: JobEvents
  /** 形状有变：返回 Promise，`run` 在宿主留下 id 之后才调用，不在这次调用里同步跑。每个插件同时最多 10 个。 */
  start(spec: JobSpec): Promise<JobId>
  list(caller?: string): Promise<JobView[]>
  get(id: JobId, caller?: string): Promise<JobView>
  /** 消费式读取：给上次读到之后的，结束后第一次读取带上结果。 */
  read(id: JobId, caller?: string): Promise<JobRead>
  /** 从字节偏移 `from` 读留着的输出，不影响消费式读取的位置。 */
  readAt(id: JobId, from: number, caller?: string): Promise<JobOutputRead>
  kill(id: JobId, caller?: string, reason?: string): Promise<KillOutcome>
  /** 等到结束或过了 `timeoutMs`（到时任务照常在跑），返回那时的快照。`signal` 只取消这次等待。 */
  wait(id: JobId, timeoutMs: number, caller?: string, signal?: AbortSignal): Promise<JobView>
  remove(id: JobId, caller?: string): Promise<void>
}
