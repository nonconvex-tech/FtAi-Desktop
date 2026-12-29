/**
 * 这个进程与 Rust 宿主的连接。进程由桌面端主进程以 Electron 的 `utilityProcess` 起（apps/electron/main/host/runtime-processes.ts），
 * 起来之后经进程间消息拿到宿主的端口与一次性票据，自己连上去（宿主一侧见 crates/plugin-host/src/runtime.rs）：第一帧出示票据，
 * 宿主答 `welcome`，说明这个进程是什么角色、给它的东西，之后每帧一条插件协议的消息（connection.ts）。
 *
 * 票据与 `welcome` 里的东西都不经命令行与环境变量：它们会被插件自己起的子进程带走，也会被本机别的进程看到。
 */

/** 宿主给这个进程的东西。 */
export interface Welcome {
  /** 宿主认定的角色：`first-party`、`third-party` 或 `external-app`。 */
  readonly role: string
  /** 宿主旁边的命令行 `ftai`。 */
  readonly cli: string | null
  /** 对外的 HTTP 端口：只有接插件路由的那个进程有。 */
  readonly webPort: number | null
  /** 外部应用的入口（`ftai app`）给的参数与 stdio 端点。 */
  readonly app: { readonly args: readonly string[]; readonly stdin: string; readonly stdout: string } | null
}

/** 一条按帧收发的连接。 */
export interface HostChannel {
  send(frame: string): void
  /** 收到的每一帧，按到达顺序；登记之前到的先攒着。 */
  onFrame(listener: (frame: string) => void): void
  /** 连接断了，宿主已经不在（崩溃或被强杀）。 */
  onClose(listener: () => void): void
}

export interface HostLink {
  readonly channel: HostChannel
  readonly welcome: Welcome
}

/** Electron 给 `utilityProcess` 的父进程端口，只用到收消息。 */
interface ParentPort {
  once(event: 'message', listener: (message: { data: unknown }) => void): void
}

let link: HostLink | undefined

/** 等主进程交来端口与票据，连上宿主。进程入口最先调用（main.ts）。 */
export async function openHostLink(parentPort = (process as { parentPort?: ParentPort }).parentPort): Promise<void> {
  if (parentPort === undefined) throw new Error('the plugin runtime is started by the desktop app')
  const { port, ticket } = await new Promise<{ port: number; ticket: string }>((resolve) => {
    parentPort.once('message', ({ data }) => { resolve(data as { port: number; ticket: string }) })
  })
  link = await connectHost(`ws://127.0.0.1:${String(port)}/runtime`, ticket)
}

/** 已经连上的宿主。 */
export function hostLink(): HostLink {
  if (link === undefined) throw new Error('the host is not connected')
  return link
}

export function connectHost(url: string, ticket: string): Promise<HostLink> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const frames = queue<string>()
    const closed = queue<void>()
    let welcomed = false
    let partial = ''
    socket.addEventListener('open', () => { socket.send(JSON.stringify({ method: 'hello', params: { ticket } })) })
    socket.addEventListener('message', ({ data }) => {
      // 太长的消息分几帧来（宿主侧 runtime.rs 的 split_frame）：以 `+` 开头的后面还有，接起来才是一条
      const received = String(data)
      if (received.startsWith('+')) {
        partial += received.slice(1)
        return
      }
      const frame = partial + received
      partial = ''
      if (welcomed) {
        frames.push(frame)
        return
      }
      welcomed = true
      const { params } = JSON.parse(frame) as { params: Welcome }
      resolve({
        welcome: params,
        channel: {
          send: (text) => { if (socket.readyState === WebSocket.OPEN) socket.send(text) },
          onFrame: frames.listen,
          onClose: closed.listen,
        },
      })
    })
    socket.addEventListener('close', () => {
      closed.push()
      reject(new Error('the host closed the connection'))
    })
    socket.addEventListener('error', () => { reject(new Error('cannot connect to the host')) })
  })
}

/** 只有一个监听者的事件，登记之前发生的攒着、登记时补上。 */
function queue<T>(): { push(item: T): void; listen(listener: (item: T) => void): void } {
  let pending: T[] = []
  let listener: ((item: T) => void) | undefined
  return {
    push(item) {
      if (listener === undefined) pending.push(item)
      else listener(item)
    },
    listen(next) {
      listener = next
      for (const item of pending) next(item)
      pending = []
    },
  }
}
