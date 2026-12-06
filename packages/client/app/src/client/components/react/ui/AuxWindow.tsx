import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AUX_WINDOW_NAME_PREFIX, type AuxWindowSize } from '@shared/aux-window'
import { mirrorDocument } from '@/lib/aux-window'
import { logger } from '@/lib/logger'
import { auxWindowService } from '@/services/aux-window.service'
import { PortalContainerContext } from './PortalContainer'

export interface AuxWindowProps {
  /** 打开它的功能；窗口名带 `feature:` 前缀与功能 id，和核心及其他插件隔开。 */
  featureId: string
  /** 功能内的窗口名：同名的窗口只开一个。 */
  name: string
  title: string
  /**
   * 打开时的尺寸（逻辑像素）。位置与大小不记，每次打开都回到这个尺寸，位置由系统决定。
   * 不给 maxWidth 时不限宽，可拖到屏幕宽；高度不设上限。
   */
  size: AuxWindowSize & { width: number; height: number }
  /** 是否置顶，缺省 true。每次打开都是置顶，变了经主进程切换；取消时 Windows 上小窗出现在任务栏、可以最小化。 */
  alwaysOnTop?: boolean
  /** 窗口被用户或系统关掉（关闭快捷键、主窗口页面导航）；调用方据此卸载本组件。 */
  onClose(): void
  children?: ReactNode
}

/**
 * 卸载后延一拍再真正关窗：开发版的 StrictMode 会立即卸载再挂载一次 effect，
 * 这时接回同一个窗口，不重开（刚 close 的同名窗口还没走完关闭，立刻 window.open 可能拿到它）。
 */
const closing = new Map<string, { child: Window; timer: ReturnType<typeof setTimeout> }>()
/** 正开着的小窗，按完整窗口名；供 focusAuxWindow 找到它。 */
const opened = new Map<string, Window>()

function frameNameOf(featureId: string, name: string) {
  return `${AUX_WINDOW_NAME_PREFIX}feature:${featureId}:${name}`
}

/** 把已开的小窗叫到最前并聚焦；没开时返回 false，调用方自己决定是否打开。 */
export function focusAuxWindow(featureId: string, name: string): boolean {
  const frameName = frameNameOf(featureId, name)
  const child = opened.get(frameName)
  if (!child || child.closed) return false
  // child.focus() 在 Electron 里只给页面焦点、不把窗口提到前面（取消置顶后被盖住时不管用），交给主进程
  auxWindowService.focus(frameName).catch((error: unknown) =>
    logger.warn('aux window: focus failed', { error }))
  return true
}

/**
 * 独立的系统小窗：可以拖到主窗口外、默认置顶，内容是本组件的 children。
 * 小窗与主窗口同一个渲染进程，children 由主窗口这棵 React 树渲染（状态、订阅与上下文都共用），只是画进小窗的文档；
 * 小窗里的弹层经 PortalContainerContext 挂到小窗自己。主窗口页面导航或刷新时主进程关掉小窗（apps/electron/main/aux-windows.ts）。
 */
export function AuxWindow({ featureId, name, title, size, alwaysOnTop = true, onClose, children }: AuxWindowProps) {
  const [root, setRoot] = useState<HTMLElement | null>(null)
  const close = useRef(onClose)
  useLayoutEffect(() => { close.current = onClose })
  const frameName = frameNameOf(featureId, name)
  useEffect(() => {
    let child: Window | null
    const pending = closing.get(frameName)
    if (pending) {
      clearTimeout(pending.timer)
      closing.delete(frameName)
      child = pending.child
    } else {
      const features = Object.entries(size)
        .flatMap(([key, value]) => value === undefined ? [] : [`${key}=${value}`])
        .join(',')
      child = window.open('', frameName, features)
    }
    if (!child || child.closed) {
      close.current()
      return
    }
    const doc = child.document
    const stopMirror = mirrorDocument(document, doc)
    // 撑满窗口的几何放在自己的样式表里：<html> 的属性会被同步成主窗口的，内联样式留不住
    const frame = doc.createElement('style')
    frame.textContent = 'html, body { height: 100%; margin: 0; overflow: hidden; }'
    doc.head.append(frame)
    const container = doc.createElement('div')
    container.style.height = '100%'
    doc.body.append(container)
    // 用户关掉小窗（关闭快捷键）时 pagehide 先于窗口销毁触发；我们自己关窗前先摘掉监听
    const closedByUser = () => close.current()
    child.addEventListener('pagehide', closedByUser)
    setRoot(container)
    const current = child
    opened.set(frameName, current)
    return () => {
      opened.delete(frameName)
      current.removeEventListener('pagehide', closedByUser)
      stopMirror()
      frame.remove()
      container.remove()
      setRoot(null)
      closing.set(frameName, { child: current, timer: setTimeout(() => {
        closing.delete(frameName)
        current.close()
      }, 0) })
    }
    // 尺寸只在打开时生效，变了不重开窗口
  }, [frameName])
  useEffect(() => {
    if (root) root.ownerDocument.title = title
  }, [root, title])
  // 窗口就绪后同步一次置顶，之后随取值切换；新开的窗口本就置顶，重复设一次无妨。
  // 主进程还没认领这个窗口时请求会被忽略，这只会发生在刚打开、取值还是缺省 true 的时候。
  useEffect(() => {
    if (!root) return
    auxWindowService.setAlwaysOnTop(frameName, alwaysOnTop).catch((error: unknown) =>
      logger.warn('aux window: set always on top failed', { error }))
  }, [root, frameName, alwaysOnTop])
  if (!root) return null
  return createPortal(<PortalContainerContext.Provider value={root}>{children}</PortalContainerContext.Provider>, root)
}
