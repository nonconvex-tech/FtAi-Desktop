/**
 * 外部应用的入口（`ftai app`，宿主的 crates/plugin-host/src/apps.rs）给应用进程的，随连上宿主时的 `welcome` 来（host-link.ts）：
 *
 * - `args`：交给插件的参数。不是经入口起的进程没有，参数是空的；
 * - `stdin`、`stdout`：两个端点（Unix 套接字的路径，或 Windows 命名管道的名字），一个读应用的 stdin，一个写应用的 stdout。
 *   这个进程自己没有 stdin，stdout 是日志；靠 stdio 通信的应用（0.12 的 `--stdio`）经这两个端点读写，写法不变。分成两个：stdin 结束时
 *   宿主整个关掉读的那个，插件照常读到结尾，还能接着往 stdout 写完（Windows 的命名管道不能只关一半）。全部插件共用。
 */
import { connect, type Socket } from 'node:net'
import { Readable } from 'node:stream'
import type { AppReady, CmdlineArgs } from '@ftai/plugin-host-api'
import type { Welcome } from './host-link.js'

export interface AppEntry {
  /** 是不是经入口起的。 */
  readonly launched: boolean
  readonly args: CmdlineArgs
  /** 读应用 stdin 的连接；没给时为 undefined。 */
  readonly stdin: Socket | undefined
  /** 写应用 stdout 的连接；没给时为 undefined。 */
  readonly stdout: Socket | undefined
}

export function openAppEntry(app: Welcome['app']): AppEntry {
  const args = Object.freeze([...app?.args ?? []])
  // 入口走了之后读写不了：宿主随之结束这个进程，不让它变成未捕获的异常。读的那个读到结尾时不替插件关写的那一半；写的那个宿主从不往回写
  const open = (endpoint: string | undefined): Socket | undefined => {
    if (endpoint === undefined) return undefined
    const socket = connect({ path: endpoint, allowHalfOpen: true })
    socket.on('error', (error) => { console.error('[plugin-runtime] app stdio:', error) })
    return socket
  }
  return { launched: app !== null, args: { get: () => args }, stdin: open(app?.stdin), stdout: open(app?.stdout) }
}

/**
 * 让插件的 `process.stdin` 读到 `source`；没给时一读就是结尾。
 *
 * Electron 在 Windows 上把 `process.stdin` 定死成一个已经结束的空流，不许重新定义：没有 `source` 时它正合用，有的时候往这个流里灌。
 */
export function takeStdin(source: Readable | undefined): void {
  if (Object.getOwnPropertyDescriptor(process, 'stdin')?.configurable !== false) {
    Object.defineProperty(process, 'stdin', { configurable: true, value: source ?? Readable.from([]) })
  } else if (source !== undefined) {
    refill(process.stdin, source)
  }
}

/** 把一个已经结束的流变回没读过的样子，内容从 `source` 来。流的构造函数本来就能对现成的对象调用（`util.inherits` 的写法）。 */
export function refill(stream: Readable, source: Readable): void {
  Reflect.apply(Readable, stream, [{ read: () => { source.resume() } }])
  // 有人读才从 source 取
  source.pause()
  source.on('data', (chunk) => { if (!stream.push(chunk)) source.pause() })
  source.once('end', () => { stream.push(null) })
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
