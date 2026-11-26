/**
 * 截图的尺寸计算。
 *
 * 透明背景不用在这里处理：Guest 在 attach 时关掉了背景透明（见 BrowserGuestManager），
 * capturePage 拿到的画面总是不透明的，可以直接编码成 JPEG。
 */

/**
 * 截图要缩到的宽度（设备像素）。
 *
 * 只受长边上限约束，不缩回 CSS 宽度：Retina 下 capturePage 给的是两倍设备像素，
 * 缩回 CSS 宽度等于把细节砍掉一半，中文细笔画会被抗锯齿冲淡成灰、蓝链接褪成紫。
 * 长边上限本来就是模型侧的降采样阈值，低于它的像素不算浪费。
 */
export function screenshotTargetWidth(rawWidth: number, rawHeight: number, maxEdge: number): number {
  // 长边是高时按比例折算宽度上限，长边是宽时直接用上限
  const widthLimit = Math.round(maxEdge * Math.min(1, rawWidth / rawHeight));
  return Math.max(1, Math.min(rawWidth, widthLimit));
}
