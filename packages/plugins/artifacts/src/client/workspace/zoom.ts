/** 两种产物共用的画布缩放范围与步长：缩放是画布级控件，行为一致。 */
export const ZOOM_MIN = 0.5
export const ZOOM_MAX = 2
export const ZOOM_STEP = 0.25
/** 触控板捏合与 Ctrl/Cmd + 滚轮每个事件的步长。 */
const WHEEL_STEP = 0.1

/** 限制在范围内并保留两位小数，避免连续加减累积浮点误差。 */
export function clampZoom(value: number): number {
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value)) * 100) / 100
}

/** 触控板捏合与 Ctrl/Cmd + 滚轮：每个事件只走一小步，连续事件累积成平滑缩放，不会一下过冲。 */
export function wheelZoom(prev: number, deltaY: number): number {
  return clampZoom(prev + (deltaY < 0 ? WHEEL_STEP : -WHEEL_STEP))
}
