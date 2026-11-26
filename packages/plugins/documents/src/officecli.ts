/**
 * 随包 officecli 的唯一子进程入口，移植自旧版 Rust `ext/documents/src/officecli.rs`。
 *
 * 直接起子进程，不经 0.12 的 `ctx.subprocess`：这是应用自带的固定程序，由界面触发、只读用户打开的文件，
 * 不经模型，所以不进沙箱、不走审批（同 plugin-git 的 runner）。
 */
import { spawn } from 'node:child_process'

/** 一次调用的结果：退出码为 0 即成功，输出按 UTF-8 宽松解码。 */
export interface OfficecliOutput {
  readonly success: boolean
  readonly stdout: string
  readonly stderr: string
}

/** 偏离默认之处，测试用。 */
export interface OfficecliRunOptions {
  /** 默认 120 秒，同旧版：大文件的版式计算可能很慢。 */
  readonly timeoutMs?: number
  /** stdout 与 stderr 合计的上限，默认 16MB，同旧版。 */
  readonly maxOutputBytes?: number
}

/**
 * 关掉自动更新、自动安装与常驻进程：每次调用都是一次性的独立进程，不联网，也不在后台留下驻留进程占着文件。
 * `OFFICECLI_RESIDENT_FLUSH=each` 与旧版一致。
 */
const OFFICECLI_ENV = {
  OFFICECLI_SKIP_UPDATE: '1',
  OFFICECLI_NO_AUTO_INSTALL: '1',
  OFFICECLI_NO_AUTO_RESIDENT: '1',
  OFFICECLI_RESIDENT_FLUSH: 'each',
}

/**
 * 运行一次 officecli。
 * @param binary - officecli 的绝对路径。
 * @param args - 参数。
 * @param signal - 中止时结束进程。
 * @returns 退出码与输出；非零退出不抛错，由调用方按命令语义给出错误。
 * @throws Error 进程起不来、超时或输出超限；中止时抛 `signal.reason`。超时与超限都会先结束进程。
 */
export function runOfficecli(binary: string, args: readonly string[], signal: AbortSignal, options: OfficecliRunOptions = {}): Promise<OfficecliOutput> {
  const timeoutMs = options.timeoutMs ?? 120_000
  const maxOutputBytes = options.maxOutputBytes ?? 16 * 1024 * 1024
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const child = spawn(binary, args, {
      env: { ...process.env, ...OFFICECLI_ENV },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outputBytes = 0
    // 主动结束进程的原因；进程随后的 close 按它失败，而不是按退出码
    let failure: unknown
    let settled = false
    const stop = (reason: unknown): void => {
      if (failure !== undefined) return
      failure = reason
      child.kill()
    }
    const timer = setTimeout(() => { stop(new Error(`officecli timed out after ${String(timeoutMs)} ms`)) }, timeoutMs)
    const aborted = (): void => { stop(signal.reason) }
    signal.addEventListener('abort', aborted, { once: true })
    const settle = (finish: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
      finish()
    }
    const collect = (chunks: Buffer[]) => (chunk: Buffer): void => {
      outputBytes += chunk.length
      if (outputBytes > maxOutputBytes) stop(new Error(`officecli output exceeded ${String(maxOutputBytes)} bytes`))
      else chunks.push(chunk)
    }
    child.stdout.on('data', collect(stdout))
    child.stderr.on('data', collect(stderr))
    // 起不来（路径不对、没有执行权限）时只有 error，不一定再有 close
    child.on('error', (error) => { settle(() => { reject(failure ?? error) }) })
    child.on('close', (code) => {
      settle(() => {
        if (failure !== undefined) reject(failure)
        else resolve({ success: code === 0, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') })
      })
    })
  })
}

/** 失败时给 officecli 自己的说明：stderr 优先，其次 stdout，截到 4000 字，同旧版。 */
export function failureMessage(output: OfficecliOutput): string {
  const detail = output.stderr.trim() || output.stdout.trim()
  return detail.slice(0, 4000)
}
