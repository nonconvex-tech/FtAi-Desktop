/**
 * 画中画：电脑操控这一路的画面源。经 `FeatureDefinition.viewSource` 交给应用，应用登记进画中画核心。
 *
 * - `watch(sessionId)` 订阅宿主的 `views`，把卡片（`ComputerUseViewCard`）换成画中画的卡片：id 是窗口号的字符串，
 *   其余字段原样；订阅时先同步推一次空数组（画面源的约定），宿主推来后整组再推。
 * - 卡片的 `mount(container, onPicture)` 订阅宿主的 `frames`（长边按卡片实际显示的像素、30 帧），用 WebCodecs 的 `VideoDecoder` 解码 H.264，
 *   画到挂在容器里的 `<canvas>`；返回的函数停止取流（中止 `frames`、关掉解码器、移走画布），重复调用不出错。
 *   卡片大小变了（调大小松手、放不下缩小）就按新尺寸重开一路。
 *   同一张卡片挂几次就各自取几路，互不影响（只有叠在最前的那张会被挂上，由核心负责）。
 * - 卡片进入完成效果就停流（取消 `frames`、关掉解码器），画布留着最后一帧；完成效果期间卡片回到进行中（下一轮又操控了
 *   这个窗口）时在同一块画布上重新开一路。
 * - 有没有画面经 `onPicture` 报给画中画（画面源的约定：挂上时算没有画面）：解出的第一帧画上画布后交出这块画布；
 *   解码出错、帧推送报错（含小程序 5 秒没有第一帧时回的错误）交 null，不抛错，之后要再挂一次。改尺寸重开一路、
 *   进完成效果停流不再报：画布上还是上一帧。完成态时挂上不取流、一直不交，画中画显示它自己留下的那一帧。
 *   帧推送正常结束（窗口关掉）不算失败，画布停在最后一帧，卡片由宿主的 `views` 撤掉。
 * - `focus()` 调宿主的 `focusWindow`，失败只记警告。
 */
import type { AgentViewCard, AgentViewSource } from '@ftai/plugin-sdk/features'
import type { ComputerUseHostRemote } from './host-remote.ts'
import type { ComputerUseFrameItem, ComputerUseViewCard } from './host-types.ts'

/**
 * 量不到容器尺寸时（还没排版、测试环境）取流的长边（像素）：画中画卡片长边上限 400 的 2 倍。
 * 量得到时按卡片实际显示的像素取（照 Codex）：卡片长边 × 屏幕倍数。固定按 800 取时，默认 272 点的卡片在 2 倍屏上
 * 只显示 544 像素，浏览器还要把画面再缩一次，小字发虚。
 */
export const VIEW_MAX_EDGE = 800
/** 卡片大小停止变化多久之后按新尺寸重开取流（毫秒）。**无依据**：拖调大小手柄时尺寸连续在变，等松手、过渡停稳再重开。 */
const RESIZE_RESTART_MS = 300
/** 取流的帧率上限。 */
export const VIEW_FPS = 30

/** 画面源用到的解码器，形状同 WebCodecs 的 `VideoDecoder`（jsdom 里没有它，测试给替身）。 */
export interface ViewDecoder {
  configure(config: { codec: string; codedWidth: number; codedHeight: number; description?: Uint8Array }): void
  decode(chunk: { type: 'key' | 'delta'; timestamp: number; data: Uint8Array }): void
  close(): void
}

/** 解码出的一帧，形状同 WebCodecs 的 `VideoFrame`：画完要 `close`。 */
export interface ViewFrame {
  readonly displayWidth: number
  readonly displayHeight: number
  close(): void
}

/** 一路挂着的画面：卡片的完成态变了时由画面源通知。 */
interface Mounted {
  /** 完成了停流（画布留着最后一帧），回到进行中重新开一路。 */
  sync(done: boolean): void
}

export interface ComputerUseViewSourceDeps {
  remote: Pick<ComputerUseHostRemote, 'views' | 'frames' | 'focusWindow'>
  /**
   * 建一个解码器。真实环境里是 `new VideoDecoder(init)`，交出编码数据前由画面源把 base64 解成字节；
   * `output` 收到的帧画到画布上，`error` 是解码出错。
   */
  createDecoder(init: { output(frame: ViewFrame): void; error(error: unknown): void }): ViewDecoder
  warn(message: string, error: unknown): void
}

/** 画布铺满画中画给的容器、不接鼠标（同内置浏览器那一路的 video）。 */
const CANVAS_STYLE = 'display:block;width:100%;height:100%;object-fit:cover;pointer-events:none'

/**
 * 按容器此刻显示的像素算取流长边；量不到（尺寸为 0 或不是有限数）时用 `VIEW_MAX_EDGE`。
 * 上限不在这里夹：小程序按协议的 `VIEW_STREAM_MAX_EDGE` 夹住请求（编码档次按它选），这里只管照显示尺寸要。
 */
function streamEdgeOf(container: HTMLElement): number {
  const box = container.getBoundingClientRect()
  const long = Math.max(box.width, box.height)
  if (!(long > 0 && Number.isFinite(long))) return VIEW_MAX_EDGE
  const scale = typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
  return Math.max(1, Math.round(long * scale))
}

/** base64 解成字节：帧数据与 avcC 都以 base64 放在宿主协议的 JSON 里。 */
function bytesOf(base64: string): Uint8Array {
  const text = atob(base64)
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index)
  return bytes
}

export function createComputerUseViewSource(deps: ComputerUseViewSourceDeps): AgentViewSource {
  return {
    watch(sessionId, listener) {
      const controller = new AbortController()
      let closed = false
      let latest: readonly ComputerUseViewCard[] = []

      /** 挂着的各路画面，按窗口号：卡片的完成态变了时逐个通知（完成了停流，回到进行中重新开流）。 */
      const mounted = new Map<number, Set<Mounted>>()

      const emit = () => {
        if (closed) return
        // 先让挂着的画面跟上卡片的完成态，再交给核心：核心拿到的卡片与此刻的取流对得上。复制一份再遍历：通知里可能停掉挂着的画面。
        for (const card of latest) for (const view of [...(mounted.get(card.windowId) ?? [])]) view.sync(card.done)
        listener(latest.map(toCard))
      }

      function toCard(card: ComputerUseViewCard): AgentViewCard {
        return {
          id: String(card.windowId),
          label: card.label,
          ...(card.icon === undefined ? {} : { icon: card.icon }),
          aspect: card.aspect,
          activeAt: card.activeAt,
          done: card.done,
          cursor: card.cursor,
          mount: (container, onPicture) => mount(card.windowId, container, onPicture),
          focus: () => focus(card.windowId),
        }
      }

      /**
       * 挂一路画面：在容器里放一块画布，向宿主要这个窗口的帧、解码画上去。返回的函数停止这一路（重复调用不出错）。
       * 同一张卡片挂几次就各取几路，互不影响。
       *
       * 取流跟着卡片的完成态走：卡片一进完成效果就取消帧推送、关掉解码器，画布留着最后一帧（变淡由画中画
       * 核心画）；完成效果期间下一轮又操控了这个窗口、卡片回到进行中，就在同一块画布上重新开一路（新的解码器）。
       * 挂上时卡片已经是完成态（完成效果期间切回这个对话、展开）不取流：完成效果期间不再取流，这块画布是空的。
       */
      function mount(windowId: number, container: HTMLElement, onPicture: (picture: HTMLCanvasElement | null) => void): () => void {
        const canvas = document.createElement('canvas')
        canvas.setAttribute('aria-hidden', 'true')
        canvas.style.cssText = CANVAS_STYLE
        container.append(canvas)
        const context = canvas.getContext('2d')
        let stopped = false
        // 取流报错或解码出错之后这一路不再自己重开，要再挂一次（同改之前）。
        let failed = false
        // 帧推送正常结束（窗口关掉）之后不再重开：卡片随后由宿主的 views 撤掉。
        let ended = false
        // 这块画布上画过帧没有：画出第一帧时把画布交给画中画。按画布记，不按这一路记：改尺寸重开、完成态回到进行中
        // 重开时画布上还留着上一帧，画面一直在，不再交。
        let painted = false
        /** 正在取的这一路与它的取流长边；完成态、出错、停止之后为 undefined。 */
        let stream: { stop(): void; edge: number } | undefined
        let restartTimer: ReturnType<typeof setTimeout> | undefined

        /** 开一路帧推送与它的解码器。 */
        function start(): void {
          const abort = new AbortController()
          let configured = false
          let decoderClosed = false
          const live = () => stream === current && !stopped
          const closeDecoder = () => {
            if (decoderClosed) return
            decoderClosed = true
            try {
              decoder.close()
            } catch (error) {
              deps.warn('computer-use: closing the picture-in-picture decoder failed', error)
            }
          }
          // 取流报错、解码出错、浏览器不支持这个编解码器：这张卡片算没画面（画中画不显示它），不抛错。
          // 已经停掉的那一路迟到的错误不算（停流时取消帧推送，迭代也可能以错误结束）。
          const fail = (error: unknown) => {
            if (!live()) return
            deps.warn('computer-use: the picture-in-picture view is unavailable', error)
            failed = true
            halt()
            onPicture(null)
          }
          const decoder = deps.createDecoder({
            output(frame) {
              // 解出的帧占着显存：画完立刻关掉；停了之后迟到的帧也要关。
              try {
                if (live()) {
                  context?.drawImage(frame as unknown as CanvasImageSource, 0, 0, canvas.width, canvas.height)
                  if (!painted) {
                    painted = true
                    onPicture(canvas)
                  }
                }
              } finally {
                frame.close()
              }
            },
            error: fail,
          })
          const configure = (item: Extract<ComputerUseFrameItem, { kind: 'config' }>) => {
            // 窗口被拖大小时帧之间会再来一条配置：按新尺寸重新配置同一个解码器，画布跟着改尺寸。
            decoder.configure({
              codec: item.codec,
              codedWidth: item.width,
              codedHeight: item.height,
              ...(item.description === undefined ? {} : { description: bytesOf(item.description) }),
            })
            configured = true
            canvas.width = item.width
            canvas.height = item.height
          }
          const edge = streamEdgeOf(container)
          const frames = deps.remote.frames({ sessionId, windowId, maxEdge: edge, fps: VIEW_FPS }, abort.signal)
          const current = {
            edge,
            stop() {
              abort.abort()
              frames.dispose()
              closeDecoder()
            },
          }
          stream = current
          void (async () => {
            try {
              for await (const item of frames) {
                if (!live()) break
                if (item.kind === 'config') configure(item)
                else if (configured) {
                  decoder.decode({ type: item.key ? 'key' : 'delta', timestamp: item.ts, data: bytesOf(item.data) })
                }
              }
              // 正常结束：窗口关掉了。不算失败，画布停在最后一帧，卡片由宿主的 views 撤掉。
              if (live()) ended = true
            } catch (error) {
              fail(error)
            }
          })()
        }

        /** 停掉正在取的这一路（帧推送取消、解码器关掉），画布不动。 */
        function halt(): void {
          const current = stream
          stream = undefined
          current?.stop()
        }

        const view: Mounted = {
          sync(done) {
            if (stopped || failed || ended) return
            if (done) halt()
            else if (stream === undefined) start()
          },
        }
        let views = mounted.get(windowId)
        if (!views) mounted.set(windowId, (views = new Set()))
        views.add(view)
        if (latest.find((card) => card.windowId === windowId)?.done !== true) start()

        // 卡片大小变了：尺寸停稳之后，按新的显示像素重开这一路（只在正在取流时；完成态回到进行中时 start 自己按当时的尺寸取）。
        // 画布不动，新一路的第一条配置到了才改尺寸、画上第一帧。
        const resizes = typeof ResizeObserver === 'function'
          ? new ResizeObserver(() => {
            clearTimeout(restartTimer)
            restartTimer = setTimeout(() => {
              if (stopped || stream === undefined || streamEdgeOf(container) === stream.edge) return
              halt()
              start()
            }, RESIZE_RESTART_MS)
          })
          : undefined
        resizes?.observe(container)

        return () => {
          if (stopped) return
          resizes?.disconnect()
          clearTimeout(restartTimer)
          halt()
          stopped = true
          views.delete(view)
          if (views.size === 0 && mounted.get(windowId) === views) mounted.delete(windowId)
          canvas.remove()
        }
      }

      function focus(windowId: number): void {
        void deps.remote.focusWindow({ sessionId, windowId }).then(
          (result) => {
            if (!result.ok) deps.warn('computer-use: bringing the window to the front failed', result.error)
          },
          (error: unknown) => deps.warn('computer-use: bringing the window to the front failed', error),
        )
      }

      // 画面源的约定：订阅时先同步推一次当前整组（此刻还没有宿主的回复，是空数组）。
      listener([])
      const views = deps.remote.views({ sessionId }, controller.signal)
      void (async () => {
        try {
          for await (const cards of views) {
            if (closed) break
            latest = cards
            emit()
          }
        } catch (error) {
          if (!closed) deps.warn('computer-use: watching the picture-in-picture cards failed', error)
        }
        // 宿主那边结束了这一路（插件停用、连接断开）：卡片不再更新，撤掉，免得留着过期的画面。
        if (!closed && latest.length > 0) {
          latest = []
          emit()
        }
      })()

      return () => {
        if (closed) return
        closed = true
        controller.abort()
        views.dispose()
      }
    },
  }
}
