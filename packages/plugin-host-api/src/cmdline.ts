/**
 * 外部应用的入口（`ftai app`）给插件的命令行、退出与启动信号（0.12 的 `@deepseek-ai/dsh-cmdline`）。入口只解析自己的参数，其余原样交给插件，
 * 任意个插件都可以读同一份。应用自己启动时没有命令行：参数是空的，`ctx.appExit` 只记日志，不关用户的应用。
 * @module
 */
import type { Context } from 'cordis'

/** 这次启动交给插件的参数。 */
export interface CmdlineArgs {
  /** 按原来的顺序；没有时是空列表。 */
  get(): readonly string[]
}

/** 请求进程退出：插件树撤销之后按这个退出码结束，只有第一次算数。 */
export type AppExit = (code: number) => void

/** 启动成功的信号。 */
export interface AppReady {
  /**
   * 启动成功之后跑一次（已经成功时马上跑），返回的函数取消还没跑的。经 `ftai app` 起时要全部插件都加载起来，有失败或启动中途调了 `ctx.appExit` 就不跑；
   * 在用户的应用里一个第三方插件失败不影响别的插件，照样跑。
   */
  onReady(listener: () => void): () => void
}

declare module 'cordis' {
  interface Context {
    readonly cmdlineArgs: CmdlineArgs
    readonly appExit: AppExit
    readonly appReady: AppReady
  }
}

/** commander 的 `Command` 里用到的部分：SDK 不依赖 commander，插件带自己的一份。 */
export interface CmdlineProgram {
  name(): string
  readonly commands: readonly CmdlineProgram[]
  exitOverride(): unknown
  configureOutput(output: { writeOut(text: string): void; writeErr(text: string): void }): unknown
  parse(args: readonly string[], options: { from: 'user' }): unknown
}

/** 有没有哪个命令声明了 action：没有时解析成功也什么都不发布，依赖它的插件就只能一直等，所以当作写错了报出来。 */
function hasAction(command: CmdlineProgram): boolean {
  if (typeof (command as unknown as { _actionHandler?: unknown })._actionHandler === 'function') return true
  return command.commands.some(hasAction)
}

/** 子命令注册时才复制这些设置：只设根命令的话，已经注册的子命令报错时会直接 `process.exit`，绕过 `ctx.appExit`。 */
function configureExitAndOutput(command: CmdlineProgram): void {
  command.exitOverride()
  command.configureOutput({
    writeOut: (text) => { process.stdout.write(text) },
    writeErr: (text) => { process.stderr.write(text) },
  })
  for (const child of command.commands) configureExitAndOutput(child)
}

/** 按结构判断 commander 的控制流错误：第三方插件带自己的 commander，`instanceof` 认不出来。 */
function isCommanderError(error: unknown): error is { exitCode: number } {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as { code?: unknown; exitCode?: unknown }
  return typeof candidate.code === 'string' && candidate.code.startsWith('commander.') && typeof candidate.exitCode === 'number'
}

/**
 * 用插件自己的 commander program 解析 `ctx.cmdlineArgs`：解析成功时跑它的 action（插件在那里发布自己的服务），`--help`、`--version` 与解析错误
 * 由 commander 写出文本后请求 `ctx.appExit`。
 * @throws 没有命令声明 action。
 */
export function parseCmdline(ctx: Context, program: CmdlineProgram): void {
  if (!hasAction(program)) throw new Error(`${program.name()}: no command in the program declares an action`)
  configureExitAndOutput(program)
  try {
    program.parse(ctx.get('cmdlineArgs')!.get(), { from: 'user' })
  } catch (error) {
    if (!isCommanderError(error)) throw error
    ctx.get('appExit')!(error.exitCode)
  }
}

/**
 * 启动成功之后 stdin 结束就以 0 退出，给靠 stdio 通信的应用绑生命周期。不读 stdin，也不让它开始流动：输入归应用自己的传输层，它接手之前到的字节不会丢。
 * 启动失败优先于同时到来的 stdin 结束；随调用它的插件撤销。
 */
export function exitOnStdinEnd(ctx: Context, label: string): void {
  const exit = ctx.get('appExit')!
  const ready = ctx.get('appReady')!
  const stdin = process.stdin
  let active = true
  let ended = false
  let cancelReady = (): void => {}
  const onEnd = (): void => {
    if (!active || ended) return
    ended = true
    cancelReady = ready.onReady(() => { exit(0) })
  }
  ctx.effect(() => () => {
    active = false
    cancelReady()
    stdin.off('end', onEnd)
  }, label)
  stdin.once('end', onEnd)
  if (stdin.readableEnded) queueMicrotask(onEnd)
}
