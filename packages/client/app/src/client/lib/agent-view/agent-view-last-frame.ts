/**
 * 画中画卡片的画面层：交给画面源的容器，以及叠放时后面的卡片显示的最后一帧（照 Codex）。
 *
 * 组件给每张卡片一个画面层（`attach`），核心在里面放一个铺满的容器交给画面源 `mount`。容器只归画面源，自成层叠上下文：
 * 画面源怎么摆、怎么增删自己的元素都只在容器里。
 * 只有最前那张取流；卡片离开最前之前，核心从画面源交出的画面元素（`mount` 的 `onPicture`）拷一帧到自己的画布上，
 * 放进同一个画面层、排在容器后面盖住它，再调画面源的停止函数。万一拷不到（画面元素这一刻画不出来）照样留一块空画布，
 * 透明，露出卡片的底色。
 */

/** 留下的那块画布带的标记（排查与测试按它找）。 */
const LAST_FRAME = 'data-agent-view-last-frame'
/** 容器铺满画面层、自成层叠上下文：画面源元素的 z-index 出不了容器，盖不住排在它后面的那一帧。 */
const CONTAINER_STYLE = 'position:absolute;inset:0;isolation:isolate'
/** 与画面源挂的画面同样铺满、同样按 cover 裁：后面的卡片按它自己的宽高比定大小，看起来就是停住的那一帧。 */
const LAST_FRAME_STYLE = 'position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:cover;pointer-events:none'
/** `HTMLMediaElement.HAVE_CURRENT_DATA`：video 至少有当前这一帧才能画。 */
const HAVE_CURRENT_DATA = 2

/** 在画面层里放一个交给画面源的容器。 */
export function createSourceContainer(frame: HTMLElement): HTMLElement {
  const container = document.createElement('div')
  container.style.cssText = CONTAINER_STYLE
  frame.prepend(container)
  return container
}

/** 把留下的那一帧盖到这个容器上面：放进容器所在的画面层、紧排在它后面。 */
export function coverWithLastFrame(container: HTMLElement, frame: HTMLCanvasElement): void {
  if (!coversContainer(container, frame)) container.after(frame)
}

/** 留下的那一帧此刻是否盖着这个容器。 */
export function coversContainer(container: HTMLElement, frame: HTMLCanvasElement | undefined): boolean {
  return frame !== undefined && frame.previousElementSibling === container
}

/** 从画面源交出的画面元素拷一帧，盖到容器上面，交回这块画布。调用方随后停止取流。 */
export function keepLastFrame(container: HTMLElement, picture: HTMLVideoElement | HTMLCanvasElement): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.setAttribute(LAST_FRAME, '')
  canvas.setAttribute('aria-hidden', 'true')
  canvas.style.cssText = LAST_FRAME_STYLE
  const size = frameSize(picture)
  if (size) {
    canvas.width = size.width
    canvas.height = size.height
    try {
      canvas.getContext('2d')?.drawImage(picture, 0, 0, size.width, size.height)
    } catch {
      // 拷不到（画面元素这一刻画不出来）就留空画布，露出底色；不是错误。
    }
  }
  container.after(canvas)
  return canvas
}

/** 画面元素此刻能拷的尺寸（像素）；还没有画面时为 null。 */
function frameSize(picture: HTMLVideoElement | HTMLCanvasElement): { width: number; height: number } | null {
  if (picture instanceof HTMLVideoElement) {
    if (picture.readyState < HAVE_CURRENT_DATA || picture.videoWidth <= 0 || picture.videoHeight <= 0) return null
    return { width: picture.videoWidth, height: picture.videoHeight }
  }
  return picture.width > 0 && picture.height > 0 ? { width: picture.width, height: picture.height } : null
}
