/**
 * 审批、沙箱与 shell 另包的一层（`ctx.approval`、`ctx.sandboxPolicy`、`ctx.sandbox`、`ctx.shell`）：接口同 0.12，跨进程后都是异步的，
 * 0.12 收 agent 句柄的参数这里收会话 id。放开给第三方，但失败时的结论不放宽：出错、超时、崩溃一律不放行。逐项的差别见移植指南的对照表。
 * @module
 */
import type {
  ApprovalConfig, ApprovalOutcome, ApprovalPolicy, ApprovalRequestEvent, ConfinedArgv, SandboxExecutionPolicy, SandboxMode,
  SandboxPolicy, ShellCollectedOutput, ShellCommandRequest, ShellCommandSpec, ShellProcessRead, ShellProcessStatus,
  ShellSandboxInfo,
} from './generated.ts'
import type { ToolExecution } from './index.ts'

/** 审批（0.12 的 `ApprovalService`）。 */
export interface ApprovalService {
  /** 部署默认的审批策略。 */
  config(): Promise<ApprovalConfig>
  /** 会话记下的审批策略，不套默认；没有记录时是 undefined。 */
  overrideOf(sessionId: string): Promise<ApprovalPolicy | undefined>
  /** 切换会话的审批策略。与生效的策略相同时不写；子 agent 的会话拒绝。模型会收到一条通知，不说是谁改的。 */
  setPolicy(sessionId: string, policy: ApprovalPolicy): Promise<void>
  /** 为进行中的工具调用申请一次批准。只有 `allowed-once` 算批准。 */
  request(execution: ToolExecution, reason?: string, displayReason?: { readonly en: string; readonly [locale: string]: string }): Promise<ApprovalOutcome>
}

/** `approval/request` 的监听者拿到的请求。`signal` 在这一轮取消或宿主不再等时触发。 */
export interface ApprovalRequest extends ApprovalRequestEvent {
  readonly signal: AbortSignal
}

/** `ctx.sandboxPolicy.resolve` 的入参。`execution` 同 `ctx.fs`：进行中工具调用的句柄。 */
export interface SandboxPolicyQuery {
  readonly sessionId?: string
  readonly execution?: ToolExecution
}

/** 沙箱策略（0.12 的 `SandboxPolicyService`）：只读，不收调用方传的模式。 */
export interface SandboxPolicyService {
  /** 带 `execution` 时是这次工具调用定下的模式，带 `sessionId` 时是会话的，都不带时是部署默认。 */
  resolve(request?: SandboxPolicyQuery): Promise<SandboxExecutionPolicy>
  /** 会话记下的沙箱模式，不套默认；没有记录时是 undefined。 */
  overrideOf(sessionId: string): Promise<SandboxMode | undefined>
  defaultMode(): Promise<SandboxMode>
  workspaceRoot(): Promise<string>
}

/** 同 0.12：没有可用的运行器时的错误码。 */
export const SANDBOX_UNAVAILABLE = 'SANDBOX_UNAVAILABLE'

/** 同 0.12：要求受限执行而这个平台没有可用的运行器。绝不回退成不围。 */
export class SandboxUnavailableError extends Error {
  readonly code = SANDBOX_UNAVAILABLE

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SandboxUnavailableError'
  }
}

/** 把命令围进沙箱（0.12 的 `SandboxProvider`）：只包启动参数，进程由调用方起。 */
export interface SandboxProvider {
  /** 模式只收 `read-only`、`workspace-write`。没有可用的运行器时抛 {@link SandboxUnavailableError}。 */
  confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv>
}

/** `ctx.shell.resolve` 的入参（0.12 的 `ShellExecRequest`）。没有 `sandboxPolicy`、`dshEnv`、`stdoutMaxBytes`，写了报 `invalid_params`。 */
export interface ShellExecRequest extends Omit<ShellCommandRequest, 'execution'> {
  /** 同 `ctx.fs`：进行中工具调用的句柄，按这次调用定下的模式围。不给时是插件自己的命令，按部署默认的模式，断网。 */
  readonly execution?: ToolExecution
  /** 触发时停下命令。 */
  signal?: AbortSignal
}

/** `ctx.shell.resolve` 的结果（0.12 的 `ShellExecSpec`）。 */
export interface ShellExecSpec extends ShellCommandSpec {
  signal?: AbortSignal
}

/** 跑完的结果（0.12 的 `ShellRunResult`）。非零退出、超时与中止都不算失败。 */
export interface ShellRunResult {
  exitCode: number | null
  signal: string | null
  /** 到时限被停下。与 `aborted` 只有一个成立。 */
  timedOut: boolean
  /** 调用方的 `signal` 或插件撤销先停下了它。 */
  aborted: boolean
  timeoutMs: number
  stdout: ShellCollectedOutput
  stderr: ShellCollectedOutput
  sandbox?: ShellSandboxInfo
}

/** 一条在跑的命令（0.12 的 `ShellExecution`）。`status`、`exitCode`、`signal`、`sandbox` 在结束时更新。 */
export interface ShellExecution {
  readonly status: ShellProcessStatus
  readonly exitCode: number | null
  readonly signal: string | null
  readonly sandbox?: ShellSandboxInfo
  /** 命令结束时兑现，不会拒绝。 */
  readonly done: Promise<void>
  /** 等它结束给出结果；命令没有跑成（起不来、运行器失败）时拒绝。 */
  result(): Promise<ShellRunResult>
  /** 上一次读取之后的输出，消费式，stderr 在 `[stderr]` 一节里。 */
  readOutput(): Promise<ShellProcessRead>
  /** 停下命令，返回是否这次停下的；已经结束时为否。 */
  kill(): Promise<boolean>
}

/** 在沙箱里跑命令（0.12 的 `ShellExecutor`）。带 `execution` 时按这次工具调用定下的模式，不带时按部署默认的模式（插件自己的命令），都断网。命令随调用方插件撤销停下。 */
export interface ShellExecutor {
  resolve(request: ShellExecRequest): Promise<ShellExecSpec>
  /** 命令规则禁止（`COMMAND_FORBIDDEN`）、没有可用的运行器（{@link SandboxUnavailableError}）时拒绝，不起进程。 */
  execute(spec: ShellExecSpec): Promise<ShellExecution>
}
