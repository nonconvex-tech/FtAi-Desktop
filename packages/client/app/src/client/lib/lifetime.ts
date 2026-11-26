/**
 * 应用资源按获取的反序释放。异步初始化在销毁后才交出的资源立即释放，
 * 单项清理失败也不能阻断其余清理；AbortSignal 仅供支持取消的操作使用。
 */
export function createLifetime(onError: (error: unknown) => void) {
  const controller = new AbortController()
  const cleanups: (() => void)[] = []
  let finish: () => void
  const ended = new Promise<void>(resolve => { finish = resolve })
  const release = (cleanup: () => void) => {
    try { cleanup() } catch (error) { onError(error) }
  }
  return {
    signal: controller.signal,
    ended,
    get disposed() { return controller.signal.aborted },
    add(cleanup: () => void) {
      if (controller.signal.aborted) release(cleanup)
      else cleanups.push(cleanup)
    },
    dispose() {
      if (controller.signal.aborted) return
      controller.abort()
      finish()
      for (const cleanup of cleanups.splice(0).reverse()) release(cleanup)
    },
  }
}
