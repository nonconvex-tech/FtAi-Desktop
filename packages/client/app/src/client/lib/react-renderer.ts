import { createElement, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'

/**
 * 一个渲染器最多拥有一个根节点。重复挂载先卸载上一根；旧调用方迟到的清理不能卸载新根。
 * 挂载工厂在组件 render 之前调用一次，返回这一代的内容与资源；StrictMode 不会重建应用运行时。
 */
export function createReactRenderer(createMount: () => { content: ReactNode; dispose: () => void }) {
  let activeUnmount: (() => void) | undefined
  let closed = false
  return {
    mount(container: HTMLElement): () => void {
      // 插件撤销是这一代渲染器的终点；启动壳迟到的 mount 不能重新打开已失去所有者的应用。
      if (closed) return () => {}
      activeUnmount?.()
      const mount = createMount()
      let root: ReturnType<typeof createRoot> | undefined
      let disposed = false
      const unmount = () => {
        if (disposed) return
        disposed = true
        if (activeUnmount === unmount) activeUnmount = undefined
        try { root?.unmount() } finally { mount.dispose() }
      }
      activeUnmount = unmount
      try {
        root = createRoot(container)
        root.render(createElement(StrictMode, null, mount.content))
      } catch (error) {
        unmount()
        throw error
      }
      return unmount
    },
    dispose() { closed = true; activeUnmount?.() },
  }
}
