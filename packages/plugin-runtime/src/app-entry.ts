/**
 * 外部应用的入口（`ftai app`，宿主的 crates/plugin-host/src/apps.rs）经环境变量给应用进程的：
 *
 * - `FTAI_APP_ARGS`：交给插件的参数（JSON 字符串数组）。应用自己启动时没有，参数是空的；
 * - `FTAI_APP_STDIN`、`FTAI_APP_STDOUT`：两个端点（Unix 套接字的路径，或 Windows 命名管道的名字），一个读应用的 stdin，一个写应用的 stdout。
 *   stdin、stdout 是这个进程与宿主的协议，靠 stdio 通信的应用（0.12 的 `--stdio`）经这两个端点读写，写法不变。分成两个：stdin 结束时宿主
 *   整个关掉读的那个，插件照常读到结尾，还能接着往 stdout 写完（Windows 的命名管道不能只关一半）。全部插件共用。
 */
import { connect, type Socket } from 'node:net'
import type { AppReady, CmdlineArgs } from '@ftai/plugin-host-api'

export interface AppEntry {
  /** 是不是经入口起的。 */
  readonly launched: boolean
  readonly args: CmdlineArgs
  /** 读应用 stdin 的连接；没给时为 undefined。 */
  readonly stdin: Socket | undefined
  /** 写应用 stdout 的连接；没给时为 undefined。 */
  readonly stdout: Socket | undefined
}

/** 读入口给的环境变量，并从进程环境里摘掉：插件自己起的子进程不该带着它们，带上的话它再起宿主或插件进程就连到这一条连接上。 */
export function takeAppEntry(env: NodeJS.ProcessEnv): AppEntry {
  const raw = env.FTAI_APP_ARGS
  const inPath = env.FTAI_APP_STDIN
  const outPath = env.FTAI_APP_STDOUT
  delete env.FTAI_APP_ARGS
  delete env.FTAI_APP_STDIN
  delete env.FTAI_APP_STDOUT
  const parsed: unknown = raw === undefined ? [] : JSON.parse(raw)
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) throw new TypeError('FTAI_APP_ARGS must be a JSON array of strings')
  const args = Object.freeze([...parsed as string[]])
  // 入口走了之后读写不了：宿主随之结束这个进程，不让它变成未捕获的异常。读的那个读到结尾时不替插件关写的那一半；写的那个宿主从不往回写
  const open = (endpoint: string | undefined): Socket | undefined => {
    if (endpoint === undefined) return undefined
    const socket = connect({ path: endpoint, allowHalfOpen: true })
    socket.on('error', (error) => { console.error('[plugin-runtime] app stdio:', error) })
    return socket
  }
  const stdin = open(inPath)
  const stdout = open(outPath)
  return { launched: raw !== undefined, args: { get: () => args }, stdin, stdout }
}

/** `ctx.appReady`：宿主说启动成功（{@link commit}）之前登记的监听者攒着，之后登记的马上跑；经入口起的应用启动中途要退出（{@link abandon}）时都不跑。 */
export class AppReadiness implements AppReady {
  private committed = false
  private abandoned = false
  private readonly listeners = new Set<() => void>()

  readonly onReady = (listener: () => void): (() => void) => {
    if (this.abandoned) return () => {}
    if (this.committed) {
      listener()
      return () => {}
    }
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  abandon(): void {
    this.abandoned = true
    this.listeners.clear()
  }

  commit(): void {
    if (this.committed || this.abandoned) return
    this.committed = true
    for (const listener of this.listeners) {
      try {
        listener()
      } catch (error) {
        console.error('[plugin-runtime] an appReady listener threw:', error)
      }
    }
    this.listeners.clear()
  }
}
