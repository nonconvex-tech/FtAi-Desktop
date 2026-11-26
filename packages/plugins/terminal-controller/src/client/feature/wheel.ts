/** xterm `terminal.modes.mouseTrackingMode` 的取值 */
export type TerminalMouseTrackingMode = 'none' | 'x10' | 'vt200' | 'drag' | 'any'

/**
 * 滚轮事件是否会被 xterm 转成鼠标上报或方向键，而不是滚动回滚区。
 * x10 协议不含滚轮：普通屏下 xterm 照常滚动 viewport，备用屏下转方向键。
 */
export function terminalWheelBypassesViewport(mode: TerminalMouseTrackingMode, altScreen: boolean): boolean {
  if (mode !== 'none' && mode !== 'x10') return true
  return altScreen
}

/**
 * 像素 delta 折算成整行，余数跨事件累计：触控板每个事件只有几个像素，逐事件取整会全部丢掉。
 * 返回值带符号，负数向上。
 */
export function createWheelRowAccumulator(): (deltaY: number, cellHeight: number) => number {
  let partial = 0
  return (deltaY, cellHeight) => {
    partial += deltaY / cellHeight
    const rows = Math.trunc(partial)
    partial -= rows
    return rows
  }
}
