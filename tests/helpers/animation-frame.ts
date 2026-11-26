/**
 * node 测试环境没有 requestAnimationFrame / cancelAnimationFrame。内置浏览器的落点重算按帧合并，
 * 在 node 环境里建了应用的测试就会报「requestAnimationFrame is not defined」。这里在导入时补一对替身。
 *
 * - 只在环境里没有时才补：jsdom 自带的不碰。
 * - 一帧用 setTimeout 排约 16ms：真计时器下排着的帧到点就跑，不会悬空；用 vi.useFakeTimers() 时可以手动推进
 *   （按计时器推进，或由假计时器接管 requestAnimationFrame）。
 * - 排着的帧是一个计时器。实现在销毁、或同步刷新已经覆盖这一帧时要取消它，否则「不留计时器」的断言会红。
 */
const FRAME_MS = 16
const scope = globalThis as unknown as {
  requestAnimationFrame?: (callback: (time: number) => void) => number
  cancelAnimationFrame?: (handle: number) => void
}
if (typeof scope.requestAnimationFrame !== 'function') {
  scope.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), FRAME_MS) as unknown as number
  scope.cancelAnimationFrame = handle => clearTimeout(handle as unknown as ReturnType<typeof setTimeout>)
}
