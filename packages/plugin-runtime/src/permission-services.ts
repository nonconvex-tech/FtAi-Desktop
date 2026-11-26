/**
 * SDK 另包一层的审批、沙箱与 shell（`ctx.approval`、`ctx.sandboxPolicy`、`ctx.sandbox`、`ctx.shell`，接口在 `@ftai/plugin-host-api`）在插件进程里的实现。
 *
 * `ctx.shell` 的生命：宿主的 `execute` 是一个流，先给 `started`，命令结束时给 `finished`；流被丢掉（`stop`）时宿主停下命令。流挂在调用方的作用域上，
 * 插件停用时命令随之停下。`finished` 带上全部事实，宿主随之放掉这条命令的记录，之后的读取用这份答复。
 *
 * 方法写在原型上：cordis 经服务访问时 `this.ctx` 是调用者的上下文，调用与注册据此记在调用方插件名下（同 services.ts）。
 * @module
 */
import { Service, type Context } from 'cordis'
import {
  SANDBOX_UNAVAILABLE, SandboxUnavailableError,
  type ApprovalConfig, type ApprovalOutcome, type ApprovalPolicy, type ApprovalService, type ConfinedArgv, type SandboxExecutionPolicy,
  type SandboxMode, type SandboxPolicy, type SandboxPolicyQuery, type SandboxPolicyService, type SandboxProvider, type ShellCollectedOutput,
  type ShellExecRequest, type ToolExecution, type ShellExecSpec, type ShellExecution, type ShellExecutor, type ShellFrame, type ShellOutcome, type ShellProcessRead,
  type ShellProcessStatus, type ShellRunResult, type ShellSandboxInfo,
} from '@ftai/plugin-host-api'
import type { HostPort } from './services.js'

type ServiceClass = new (ctx: Context) => Service

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

/** 没有可用的运行器翻成 0.12 同名的错误类，其余（命令规则禁止、参数不对、宿主断开）原样抛。 */
function unavailable(error: unknown): unknown {
  return codeOf(error) === SANDBOX_UNAVAILABLE ? new SandboxUnavailableError((error as Error).message, { cause: error }) : error
}

export function approvalService(host: HostPort): ServiceClass {
  return class Approval extends Service implements ApprovalService {
    constructor(ctx: Context) {
      super(ctx, 'approval')
    }

    async config(): Promise<ApprovalConfig> {
      return await host.call('approval', 'config', [], host.pluginOf(this.ctx)) as ApprovalConfig
    }

    async overrideOf(sessionId: string): Promise<ApprovalPolicy | undefined> {
      return (await host.call('approval', 'overrideOf', [sessionId], host.pluginOf(this.ctx)) as ApprovalPolicy | null) ?? undefined
    }

    async setPolicy(sessionId: string, policy: ApprovalPolicy): Promise<void> {
      await host.call('approval', 'setPolicy', [sessionId, policy], host.pluginOf(this.ctx))
    }

    async request(execution: ToolExecution, reason?: string, displayReason?: { readonly en: string; readonly [locale: string]: string }): Promise<ApprovalOutcome> {
      return await host.call('approval', 'request', [execution.token, reason ?? null, displayReason ?? null], host.pluginOf(this.ctx)) as ApprovalOutcome
    }
  }
}

export function sandboxPolicyService(host: HostPort): ServiceClass {
  return class SandboxPolicyProxy extends Service implements SandboxPolicyService {
    constructor(ctx: Context) {
      super(ctx, 'sandboxPolicy')
    }

    async resolve({ execution, ...request }: SandboxPolicyQuery = {}): Promise<SandboxExecutionPolicy> {
      const wire = execution === undefined ? request : { ...request, execution: execution.token }
      return await host.call('sandboxPolicy', 'resolve', [wire], host.pluginOf(this.ctx)) as SandboxExecutionPolicy
    }

    async overrideOf(sessionId: string): Promise<SandboxMode | undefined> {
      return (await host.call('sandboxPolicy', 'overrideOf', [sessionId], host.pluginOf(this.ctx)) as SandboxMode | null) ?? undefined
    }

    async defaultMode(): Promise<SandboxMode> {
      return await host.call('sandboxPolicy', 'defaultMode', [], host.pluginOf(this.ctx)) as SandboxMode
    }

    async workspaceRoot(): Promise<string> {
      return await host.call('sandboxPolicy', 'workspaceRoot', [], host.pluginOf(this.ctx)) as string
    }
  }
}

export function sandboxService(host: HostPort): ServiceClass {
  return class SandboxProxy extends Service implements SandboxProvider {
    constructor(ctx: Context) {
      super(ctx, 'sandbox')
    }

    async confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
      try {
        return await host.call('sandbox', 'confine', [argv, policy], host.pluginOf(this.ctx), signal) as ConfinedArgv
      } catch (error) {
        throw unavailable(error)
      }
    }
  }
}

const NOTHING_NEW: ShellProcessRead = Object.freeze({ delta: '', lossy: false })
const NO_OUTPUT: ShellCollectedOutput = Object.freeze({ text: '', truncated: false })

/** 一条在跑的命令。 */
class Execution implements ShellExecution {
  status: ShellProcessStatus = 'running'
  exitCode: number | null = null
  signal: string | null = null
  sandbox?: ShellSandboxInfo
  readonly done: Promise<void>
  /** 结束了：之后不再问宿主。 */
  private settled = false
  private outcome: ShellOutcome | undefined
  /** 宿主断开、服务撤销这类不是调用方要停的情况。 */
  private lost: unknown
  private abortedFirst = false
  /** `finished` 带来的、还没交出去的输出。 */
  private unread: ShellProcessRead | undefined

  constructor(
    private readonly call: (method: 'readOutput' | 'kill') => Promise<unknown>,
    frames: AsyncIterator<ShellFrame>,
    stop: AbortController,
    release: () => void,
    private readonly timeoutMs: number,
    caller: AbortSignal | undefined,
  ) {
    // 调用方的信号只停命令、不丢流：`finished` 还要带回已有的输出
    const aborted = (): void => {
      this.abortedFirst = true
      void this.kill().catch(() => {})
    }
    if (caller?.aborted === true) aborted()
    else caller?.addEventListener('abort', aborted, { once: true })
    this.done = (async () => {
      try {
        const { done, value } = await frames.next()
        if (done !== true && value.kind === 'finished') this.finish(value.outcome)
        else this.lost = new Error('the shell stream ended without a result')
      } catch (error) {
        // 插件撤销时流被丢掉，算中止；其余是失败，交给 `result()`
        if (stop.signal.aborted) this.abortedFirst = true
        else this.lost = error
      } finally {
        this.settled = true
        if (this.outcome === undefined) this.status = 'killed'
        caller?.removeEventListener('abort', aborted)
        release()
      }
    })()
  }

  private finish(outcome: ShellOutcome): void {
    this.outcome = outcome
    this.unread = outcome.rest
    this.status = outcome.status
    this.exitCode = outcome.exitCode
    this.signal = outcome.signal
    if (outcome.sandbox !== undefined) this.sandbox = outcome.sandbox
  }

  async result(): Promise<ShellRunResult> {
    await this.done
    const outcome = this.outcome
    if (outcome === undefined) {
      if (this.lost !== undefined) throw this.lost
      return { exitCode: null, signal: null, timedOut: false, aborted: true, timeoutMs: this.timeoutMs, stdout: NO_OUTPUT, stderr: NO_OUTPUT }
    }
    if (outcome.failure !== undefined) {
      const { code, message } = outcome.failure
      throw code === SANDBOX_UNAVAILABLE ? new SandboxUnavailableError(message) : Object.assign(new Error(message), { code })
    }
    return {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      timedOut: outcome.timedOut,
      aborted: this.abortedFirst && !outcome.timedOut,
      timeoutMs: outcome.timeoutMs,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      ...outcome.sandbox === undefined ? {} : { sandbox: outcome.sandbox },
    }
  }

  async readOutput(): Promise<ShellProcessRead> {
    if (!this.settled) {
      try {
        return await this.call('readOutput') as ShellProcessRead
      } catch (error) {
        if (codeOf(error) !== 'shell/not-running') throw error
        await this.done
      }
    }
    const read = this.unread ?? NOTHING_NEW
    this.unread = undefined
    return read
  }

  async kill(): Promise<boolean> {
    return this.settled ? false : await this.call('kill') as boolean
  }
}

export function shellService(host: HostPort): ServiceClass {
  return class Shell extends Service implements ShellExecutor {
    constructor(ctx: Context) {
      super(ctx, 'shell')
    }

    async resolve({ signal, execution, ...request }: ShellExecRequest): Promise<ShellExecSpec> {
      signal?.throwIfAborted()
      const wire = execution === undefined ? request : { ...request, execution: execution.token }
      const spec = await host.call('shell', 'resolve', [wire], host.pluginOf(this.ctx)) as ShellExecSpec
      return signal === undefined ? spec : { ...spec, signal }
    }

    async execute({ signal, ...spec }: ShellExecSpec): Promise<ShellExecution> {
      signal?.throwIfAborted()
      const plugin = host.pluginOf(this.ctx)
      const stop = new AbortController()
      // 挂在调用方的作用域上：插件停用时命令随之停下，不用自己收拾
      const release = this.ctx.effect(() => () => { stop.abort() }, 'shell.execute')
      const frames = host.stream('shell', 'execute', [spec], plugin, stop.signal)[Symbol.asyncIterator]() as AsyncIterator<ShellFrame>
      let id: string
      try {
        const first = await frames.next()
        if (first.done === true || first.value.kind !== 'started') throw new Error('the shell stream ended before the command started')
        id = first.value.id
      } catch (error) {
        void release()
        throw unavailable(error)
      }
      return new Execution((method) => host.call('shell', method, [id], plugin), frames, stop, () => { void release() }, spec.timeoutMs, signal)
    }
  }
}
