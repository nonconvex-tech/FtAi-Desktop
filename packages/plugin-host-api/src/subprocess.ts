/**
 * 插件进程里的子进程服务（同 0.12 的 `ctx.subprocess`）：显式给全的启动请求、环境清洗、进程组的宽限终止、等整组退出、
 * 只留尾部的输出收集。进程随调用方的作用域撤销被杀掉。
 *
 * 它不是权限边界，也不经沙箱与审批：插件进程本来就能用 Node 的 `child_process`。要在会话的沙箱里跑命令用别的服务。
 * @module
 */
import type { Readable, Writable } from 'node:stream'

/** stdin：`ignore` 接到空设备；`pipe` 给出 `stdin` 流；`{ data }` 写完就关。 */
export type SubprocessStdinMode = 'ignore' | 'pipe' | { readonly data: string }

/** 收集一条输出：内存里只留尾部 `maxBytes`；给了 `spill` 时超出后把整条流写进私有临时文件，超过它的 `maxBytes` 就删掉不留。 */
export interface SubprocessCollect {
  readonly maxBytes: number
  readonly spill?: { readonly maxBytes: number }
}

/** stdout、stderr：`pipe` 给出原始流；`inherit` 接到插件进程的 stderr（stdout 也是，插件进程的 stdout 是协议）；对象是收集。 */
export type SubprocessOutputMode = 'pipe' | 'inherit' | SubprocessCollect

export interface SubprocessStdio {
  readonly stdin: SubprocessStdinMode
  readonly stdout: SubprocessOutputMode
  readonly stderr: SubprocessOutputMode
}

/** 一次启动：每一项都显式给出，这里不设默认值。 */
export interface SubprocessSpawnSpec {
  /** 程序与参数，不经 shell。 */
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdio: SubprocessStdio
  /** 宽限（毫秒，正数）：终止时 SIGTERM 之后等这么久再 SIGKILL；进程退出后等收集的管道关上也最多等这么久。Windows 没有宽限，直接结束进程树。 */
  readonly graceMs: number
  /** 触发时开始终止。时限与原因由调用方管。 */
  readonly signal?: AbortSignal | undefined
  /** 合并在清洗过的环境上：字符串是有意给的，带凭据的名字也留着；`undefined` 去掉一项。 */
  readonly env?: NodeJS.ProcessEnv | undefined
}

/** 直接子进程的退出（Node 的 `exit` 事件）。不分超时或取消：调用方看自己的 `signal`。 */
export interface SubprocessOutcome {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
}

export interface SubprocessOutputRead {
  /** 从请求的位置起的文字；`lossy` 时是留着的全部尾部。 */
  readonly text: string
  /** 下次从这里读。 */
  readonly nextOffset: number
  /** 请求的位置已经滑出尾部窗口，中间缺的只有落盘的文件里有。 */
  readonly lossy: boolean
  /** 完整输出的文件，建了且没丢时有。 */
  readonly spillPath?: string
}

/** 按整条流的字节偏移读，不消费：几个读者互不影响，退出后照样能读。 */
export interface SubprocessOutputReader {
  readFrom(fromByte: number): SubprocessOutputRead
}

export interface SubprocessCollectedOutputs {
  readonly stdout?: SubprocessOutputReader
  readonly stderr?: SubprocessOutputReader
}

/** 一个跑着的子进程与它的进程组。 */
export interface SubprocessHandle {
  readonly stdin: Writable | undefined
  readonly stdout: Readable | undefined
  readonly stderr: Readable | undefined
  readonly collected: SubprocessCollectedOutputs
  /** 直接子进程退出后兑现（收集的管道关上或过了宽限）；起不来时拒绝。 */
  readonly done: Promise<SubprocessOutcome>
  /** 开始终止整个进程组。可以重复调用，整组不在了就什么也不做。 */
  terminate(): void
  /** 等整个进程组都不在，不只是直接子进程。`signal` 先触发时为 false。 */
  waitForExit(signal?: AbortSignal): Promise<boolean>
}

/** 选 shell 用的环境事实。 */
export interface SubprocessTerminalEnvironment {
  readonly platform: 'posix' | 'windows'
  readonly defaultShell?: string
}

/** 找不到可执行文件。 */
export class SubprocessExecutableNotFoundError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SubprocessExecutableNotFoundError'
  }
}

/** 同 0.12 的 `ctx.subprocess`，没有 `spawnTerminal`。 */
export interface SubprocessService {
  /** 绝对路径核对一下；裸名字按 `PATH`（清洗过的环境加 `env`）找；带分隔符的相对路径报错。 */
  resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>
  terminalEnvironment(signal?: AbortSignal): Promise<SubprocessTerminalEnvironment>
  /** 同步给出句柄。已中止或请求写错时同步抛错；进程起不来时 `done` 拒绝。 */
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle
}

declare module 'cordis' {
  interface Context {
    subprocess: SubprocessService
  }
}
