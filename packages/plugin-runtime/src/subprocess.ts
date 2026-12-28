/**
 * `ctx.subprocess`（接口在 `@ftai/plugin-host-api`）的实现，移植自 0.12 的 subprocess-local，只写 TS，不经宿主：
 *
 * - 环境：插件进程的环境去掉带凭据的名字与宿主自己的变量，调用方给的 `env` 合并在上面；
 * - 进程组：POSIX 上每个子进程自成一组，终止时整组 SIGTERM，过了宽限还有进程就 SIGKILL；Windows 用 `taskkill /T /F` 直接结束进程树
 *   （0.12 另有 Job 对象与 Linux 的 systemd scope，产品平台是 macOS 与 Windows，这里只留进程组与进程树这一档）；
 * - 生命周期：进程挂在调用方的作用域上，撤销时终止并等整组退出；进程退出时（含宿主硬杀之外的退出路径）同步 SIGKILL 还活着的组。
 *
 * 这不是权限边界：不经沙箱、不经审批，插件进程本来就能用 `child_process`。
 */
import { spawn as spawnChild, spawnSync, type ChildProcess, type StdioOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, constants, mkdtempSync, openSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeSync } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { Service, type Context } from 'cordis'
import {
  SubprocessExecutableNotFoundError,
  type SubprocessCollect, type SubprocessHandle, type SubprocessOutcome, type SubprocessOutputMode, type SubprocessOutputRead,
  type SubprocessService, type SubprocessSpawnSpec, type SubprocessTerminalEnvironment,
} from '@ftai/plugin-host-api'

type ServiceClass = new (ctx: Context) => Service

const MAX_TIMER_DELAY_MS = 2_147_483_647
/** 轮询整组是否还在的间隔。定时器不 unref：等退出的调用方要靠它撑住事件循环。 */
const ALIVE_POLL_MS = 15

/** 带凭据的名字不交给子进程（同 0.12、同宿主的 shell）。 */
const SENSITIVE_ENV = /KEY|PASSWORD|SECRET|TOKEN/i
/** 宿主自己的变量（`FTAI_*`、旧名 `DSH_*`）不漏给子进程；`ELECTRON_RUN_AS_NODE` 是拉起插件进程用的，漏下去子进程里的 Electron 应用就不是应用了。 */
const HOST_ENV = /^(FTAI_|DSH_|ELECTRON_RUN_AS_NODE$)/i

/** 清洗过的环境加上调用方给的。Windows 的变量名不分大小写，调用方的要顶掉同名的。 */
function childEnv(extra?: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !SENSITIVE_ENV.test(key) && !HOST_ENV.test(key)) env[key] = value
  }
  if (process.platform !== 'win32') return { ...env, ...extra }
  let entries: [string, string | undefined][] = Object.entries(env)
  for (const [key, value] of Object.entries(extra ?? {})) {
    const normalized = key.toUpperCase()
    entries = entries.filter(([inherited]) => inherited.toUpperCase() !== normalized)
    entries.push([key, value])
  }
  return Object.fromEntries(entries)
}

function environmentValue(env: NodeJS.ProcessEnv, name: 'PATH' | 'PATHEXT'): string | undefined {
  const exact = env[name]
  if (exact !== undefined || process.platform !== 'win32') return exact
  return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1]
}

let spillDir: string | undefined
let spillCounter = 0

/** 落盘文件的目录：本进程私有（0700），固定路径可能被别的用户读到或抢先建成符号链接。 */
function privateSpillDir(): string {
  spillDir ??= mkdtempSync(join(tmpdir(), 'ftai-subprocess-'))
  return spillDir
}

/**
 * 一条输出：内存里只留尾部（错误和结果都在尾部），第一次超出时把整条流写进文件，超过上限就删掉不留。写文件失败只丢文件，
 * 不打断收集：这段代码跑在流的 `data` 监听者里，抛出去就是未捕获的异常。
 */
class OutputCollector {
  private chunks: Buffer[] = []
  private bytes = 0
  private total = 0
  private spillFd: number | undefined
  private spillFile: string | undefined
  private spillDisabled: boolean

  constructor(private readonly maxBytes: number, private readonly label: string, private readonly spillMaxBytes: number | undefined) {
    this.spillDisabled = spillMaxBytes === undefined
  }

  push(chunk: Buffer): void {
    this.total += chunk.length
    const overflows = this.bytes + chunk.length > this.maxBytes
    if (!this.spillDisabled && (overflows || this.spillFd !== undefined)) this.spill(chunk)
    this.chunks.push(chunk)
    this.bytes += chunk.length
    while (this.bytes > this.maxBytes) {
      const head = this.chunks[0] as Buffer
      const excess = this.bytes - this.maxBytes
      if (head.length <= excess) {
        this.chunks.shift()
        this.bytes -= head.length
      } else {
        // 按字节裁到正好是上限：留下的总是最后 maxBytes，与流怎么分块无关
        this.chunks[0] = head.subarray(excess)
        this.bytes -= excess
      }
    }
  }

  private spill(chunk: Buffer): void {
    if (this.total > (this.spillMaxBytes as number)) {
      this.discardSpill()
      return
    }
    try {
      if (this.spillFd === undefined) {
        // 随机后缀 + `wx`（路径已存在就失败，符号链接也一样）+ 只有本人可读写
        const file = join(privateSpillDir(), `ftai-subprocess-${String(process.pid)}-${String(++spillCounter)}-${randomBytes(6).toString('hex')}-${this.label}.log`)
        const fd = openSync(file, 'wx', 0o600)
        this.spillFile = file
        this.spillFd = fd
        for (const prior of this.chunks) writeSync(fd, prior)
      }
      writeSync(this.spillFd, chunk)
    } catch (error) {
      this.discardSpill()
      console.error(`[plugin-runtime] could not write the complete ${this.label} stream to its spill file; only the in-memory tail is kept:`, error)
    }
  }

  private discardSpill(): void {
    const fd = this.spillFd
    const file = this.spillFile
    this.spillFd = undefined
    this.spillFile = undefined
    this.spillDisabled = true
    try {
      if (fd !== undefined) closeSync(fd)
      if (file !== undefined) unlinkSync(file)
    } catch {
      // 最多留下一个不超过上限的文件
    }
  }

  readFrom(fromByte: number): SubprocessOutputRead {
    const windowStart = this.total - this.bytes
    const buffer = Buffer.concat(this.chunks)
    const lossy = fromByte < windowStart
    return {
      text: (lossy ? buffer : buffer.subarray(fromByte - windowStart)).toString('utf8'),
      nextOffset: this.total,
      lossy,
      ...this.spillFile === undefined ? {} : { spillPath: this.spillFile },
    }
  }

  /** 流结束后关上文件。关失败说明文件可能缺了尾巴，不再给出它。 */
  seal(): void {
    if (this.spillFd === undefined) return
    try {
      closeSync(this.spillFd)
    } catch {
      this.spillFile = undefined
    }
    this.spillFd = undefined
  }
}

/** Linux 上组里可能只剩僵尸（容器里没人收养）：`kill(-pid, 0)` 还成功，算不在了。读不了 `/proc` 时为 undefined。 */
function linuxGroupHasLiveMembers(group: number): boolean | undefined {
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return undefined
  }
  let matched = false
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8')
      // `pid (comm) state ppid pgrp ...`：comm 里可能有括号，从最后一个右括号往后数
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (Number(pgrp) !== group) continue
      matched = true
      if (state !== undefined && !/^[ZXx]$/.test(state)) return true
    } catch {
      // 进程刚好没了
    }
  }
  return matched ? false : undefined
}

function validateSpec(spec: SubprocessSpawnSpec): void {
  if (!Number.isFinite(spec.graceMs) || spec.graceMs <= 0 || spec.graceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`subprocess graceMs must be a positive finite number no greater than ${String(MAX_TIMER_DELAY_MS)}`)
  }
  if (spec.signal?.aborted === true) throw new Error(`aborted before spawn: ${String(spec.signal.reason ?? 'aborted')}`)
  const [program] = spec.argv
  if (program === undefined || program.length === 0) throw new Error('invalid argv: expected a non-empty program name at argv[0]')
  if ('control' in spec.stdio) throw new Error('subprocess stdio.control is not supported')
}

interface ManagedProcess extends SubprocessHandle {
  /** 没起来时为 undefined。 */
  readonly pid: number | undefined
  /** 同步强杀：进程要退出了，不能等也不能起定时器。 */
  killNow(): void
}

function isCollect(mode: SubprocessOutputMode): mode is SubprocessCollect {
  return mode !== 'pipe' && mode !== 'inherit'
}

/** 插件进程的 stdout 是协议，子进程写进去就拆散了协议：`inherit` 一律接到 stderr，同插件自己的 stdout。 */
function outputStdio(mode: SubprocessOutputMode): 'pipe' | 2 {
  return mode === 'inherit' ? 2 : 'pipe'
}

function startProcess(spec: SubprocessSpawnSpec): ManagedProcess {
  const windows = process.platform === 'win32'
  const [program, ...args] = spec.argv
  const stdio: StdioOptions = [spec.stdio.stdin === 'ignore' ? 'ignore' : 'pipe', outputStdio(spec.stdio.stdout), outputStdio(spec.stdio.stderr)]
  const child: ChildProcess = spawnChild(program as string, args, {
    cwd: spec.cwd,
    env: childEnv(spec.env),
    stdio,
    // POSIX 上自成一个进程组，整组才收得到信号；Windows 没有进程组，按进程树结束
    detached: !windows,
    windowsHide: windows,
  })
  const pid = child.pid

  const direct = new Promise<SubprocessOutcome>((resolve, reject) => {
    // 不用 once：起来之后的错误（如发信号失败）也会走这个事件，没有监听者就成了未捕获的异常
    child.on('error', reject)
    child.once('exit', (exitCode, signal) => { resolve({ exitCode, signal }) })
  })
  let directSettled = false
  const directEnded = (): void => { directSettled = true }
  void direct.then(directEnded, directEnded)

  let stopped = false
  const alive = (): boolean => {
    if (stopped || pid === undefined) return false
    if (windows) return child.exitCode === null && child.signalCode === null
    try {
      process.kill(-pid, 0)
      return !(directSettled && process.platform === 'linux' && linuxGroupHasLiveMembers(pid) === false)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ESRCH') return false
      return code === 'EPERM' || (child.exitCode === null && child.signalCode === null)
    }
  }

  const signalTree = (signal: NodeJS.Signals): void => {
    if (pid === undefined) return
    if (windows) {
      // 结果不看：进程树已经不在、退出的竞争、没有 taskkill，都与 POSIX 的 ESRCH 一样可以接受
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      return
    }
    try {
      process.kill(-pid, signal)
    } catch {
      try {
        child.kill(signal)
      } catch {
        // 已经退出
      }
    }
  }

  const collectStream = (mode: SubprocessOutputMode, stream: Readable | null, label: string): OutputCollector | undefined => {
    if (!isCollect(mode) || stream === null) return undefined
    const collector = new OutputCollector(mode.maxBytes, label, mode.spill?.maxBytes)
    stream.on('data', (chunk: Buffer) => { collector.push(chunk) })
    return collector
  }
  const stdoutCollector = collectStream(spec.stdio.stdout, child.stdout, 'stdout')
  const stderrCollector = collectStream(spec.stdio.stderr, child.stderr, 'stderr')
  const streamClosed = (mode: SubprocessOutputMode, stream: Readable | null): Promise<void> | undefined => {
    if (mode === 'inherit' || stream === null) return undefined
    return new Promise((resolve) => {
      stream.once('end', resolve)
      stream.once('close', resolve)
      stream.once('error', resolve)
    })
  }
  const stdoutClosed = streamClosed(spec.stdio.stdout, child.stdout)
  const stderrClosed = streamClosed(spec.stdio.stderr, child.stderr)
  const stopCollectors = (): void => {
    // 只强关自己收集的管道；`pipe` 的流归调用方，随子进程关
    if (stdoutCollector !== undefined) child.stdout?.destroy()
    if (stderrCollector !== undefined) child.stderr?.destroy()
    stdoutCollector?.seal()
    stderrCollector?.seal()
  }

  let graceTimer: NodeJS.Timeout | undefined
  let terminationStarted = false
  let exitObservation: Promise<void> | undefined

  const observeExit = (): Promise<void> => {
    exitObservation ??= (async () => {
      while (alive()) await new Promise((wake) => setTimeout(wake, ALIVE_POLL_MS))
      stopped = true
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      graceTimer = undefined
      spec.signal?.removeEventListener('abort', terminate)
    })()
    return exitObservation
  }

  function terminate(): void {
    if (stopped || terminationStarted) return
    terminationStarted = true
    if (alive()) signalTree('SIGTERM')
    // 直接子进程退出之后也不清掉：宽限过了，留在组里的孙进程还要收到 SIGKILL。整组不在时由下面的观察清掉，所以先定时再观察
    graceTimer = setTimeout(() => {
      graceTimer = undefined
      if (alive()) signalTree('SIGKILL')
    }, spec.graceMs)
    void observeExit()
  }
  spec.signal?.addEventListener('abort', terminate, { once: true })

  if (typeof spec.stdio.stdin === 'object' && child.stdin !== null) {
    // 尽力而为：结果看退出与输出，子进程不读 stdin 时的 EPIPE 不算错
    child.stdin.on('error', () => {})
    child.stdin.end(spec.stdio.stdin.data)
  }

  const done = new Promise<SubprocessOutcome>((resolve, reject) => {
    let settled = false
    let drainTimer: NodeJS.Timeout | undefined
    const settle = (outcome: SubprocessOutcome): void => {
      if (settled) return
      settled = true
      if (drainTimer !== undefined) clearTimeout(drainTimer)
      stopCollectors()
      resolve(outcome)
    }
    direct.then((outcome) => {
      if (stdoutClosed === undefined && stderrClosed === undefined) {
        settle(outcome)
        return
      }
      // 留在后台的孙进程可能占着管道：最多再等一个宽限
      drainTimer = setTimeout(() => { settle(outcome) }, spec.graceMs)
      void Promise.all([stdoutClosed, stderrClosed]).then(() => { settle(outcome) })
    }, (error: unknown) => {
      settled = true
      terminate()
      stopCollectors()
      reject(error as Error)
    })
  })

  return {
    pid,
    stdin: spec.stdio.stdin === 'pipe' ? child.stdin ?? undefined : undefined,
    stdout: spec.stdio.stdout === 'pipe' ? child.stdout ?? undefined : undefined,
    stderr: spec.stdio.stderr === 'pipe' ? child.stderr ?? undefined : undefined,
    collected: {
      ...stdoutCollector === undefined ? {} : { stdout: stdoutCollector },
      ...stderrCollector === undefined ? {} : { stderr: stderrCollector },
    },
    done,
    terminate,
    waitForExit: async (signal) => {
      if (signal?.aborted === true) return false
      const exited = observeExit().then(() => true)
      if (signal === undefined) return await exited
      return await new Promise<boolean>((resolve, reject) => {
        const aborted = (): void => { resolve(false) }
        signal.addEventListener('abort', aborted, { once: true })
        exited.then(resolve, reject).finally(() => { signal.removeEventListener('abort', aborted) })
      })
    },
    killNow: () => {
      if (alive()) signalTree('SIGKILL')
    },
  }
}

/** 把起了的进程树报给宿主：本进程崩溃或被强行结束时跑不到自己的收尾，由宿主接着结束。 */
export interface SubprocessRegistry {
  started(pid: number): void
  /** 整棵树都退出了。 */
  ended(pid: number): void
}

export class SubprocessRuntime {
  /** 整组还没确认退出的进程：幸存的孙进程也要收得到最后的强杀。 */
  private readonly live = new Set<ManagedProcess>()
  readonly service: ServiceClass

  constructor(private readonly registry: SubprocessRegistry) {
    this.service = this.serviceClass()
  }

  /** 同步强杀全部还活着的进程组：插件进程要退出了（或收尾到了时限）。 */
  killAll(): void {
    for (const handle of this.live) {
      try {
        handle.killNow()
      } catch {
        // 一个杀不了不挡住其余的
      }
    }
  }

  /** 进程退出时：强杀还活着的；没有落盘文件的目录顺手删掉，有的留着（0.12 同样留给系统清理）。 */
  installExitHook(): void {
    process.prependListener('exit', () => {
      this.killAll()
      if (spillDir !== undefined) {
        try {
          rmdirSync(spillDir)
        } catch {
          // 不为空，或已被清理
        }
      }
    })
  }

  private serviceClass(): ServiceClass {
    const { live, registry } = this
    const forget = (handle: ManagedProcess): void => {
      if (live.delete(handle) && handle.pid !== undefined) registry.ended(handle.pid)
    }
    return class Subprocess extends Service implements SubprocessService {
      constructor(ctx: Context) {
        super(ctx, 'subprocess')
      }

      async resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string> {
        if (command.length === 0) throw new Error('subprocess: executable must be non-empty')
        signal?.throwIfAborted()
        const environment = childEnv(env)
        const absolute = isAbsolute(command)
        if (!absolute && (command.includes('/') || (process.platform === 'win32' && command.includes('\\')))) {
          throw new Error(`subprocess: command ${JSON.stringify(command)} is a relative path; use an absolute path or a bare PATH name`)
        }
        const extensions = process.platform === 'win32' && extname(command) === ''
          ? (environmentValue(environment, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';')
          : ['']
        const candidates = absolute ? [command] : (environmentValue(environment, 'PATH') ?? '').split(delimiter).flatMap((directory) =>
          extensions.map((extension) => resolve(process.cwd(), directory, command + extension)))
        for (const candidate of candidates) {
          signal?.throwIfAborted()
          try {
            if (!(await stat(candidate)).isFile()) continue
            await access(candidate, constants.X_OK)
            signal?.throwIfAborted()
            return candidate
          } catch (error) {
            if (signal?.aborted === true) throw error
          }
        }
        throw new SubprocessExecutableNotFoundError(absolute
          ? `subprocess: command ${JSON.stringify(command)} is not an executable file`
          : `subprocess: command ${JSON.stringify(command)} was not found on PATH`)
      }

      async terminalEnvironment(signal?: AbortSignal): Promise<SubprocessTerminalEnvironment> {
        signal?.throwIfAborted()
        const platform = process.platform === 'win32' ? 'windows' : 'posix'
        const defaultShell = platform === 'windows' ? process.env['ComSpec'] : process.env['SHELL'] || userInfo().shell
        return { platform, ...defaultShell === undefined || defaultShell === null || defaultShell === '' ? {} : { defaultShell } }
      }

      spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
        validateSpec(spec)
        let handle!: ManagedProcess
        // 起进程之前就挂上：作用域已撤销时这里抛错，不起。撤销时终止并等整组退出，不只是直接子进程
        const release = this.ctx.effect(() => {
          handle = startProcess(spec)
          live.add(handle)
          if (handle.pid !== undefined) registry.started(handle.pid)
          return async () => {
            handle.terminate()
            await Promise.allSettled([handle.done, handle.waitForExit()])
            forget(handle)
          }
        }, `subprocess.spawn(${spec.argv[0] as string})`)
        // 整组都退出了才放手：扛着 SIGTERM 的孙进程还要能被升级成 SIGKILL
        const gone = (): void => {
          void handle.waitForExit().then(() => {
            forget(handle)
            void release()
          })
        }
        void handle.done.then(gone, gone)
        return handle
      }
    }
  }
}
