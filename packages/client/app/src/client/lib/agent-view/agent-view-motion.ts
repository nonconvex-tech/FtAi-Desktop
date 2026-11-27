/**
 * 画中画叠放换序时卡片「飞」的动画曲线（照 Codex 录屏实测的效果）。
 *
 * 实测：被点的卡片（或 agent 又操作、回到最前的那张）沿叠放的斜线直线飞到最前的槽位，原来在它前面的卡片同时各退一层，
 * 大小、透明度不变；进度是指数缓出 1 − e^(−t/0.12 秒)（0.1 秒约 56%、0.2 秒约 82%、0.3 秒约 92%、0.4 秒约 97%），约 0.5 秒停稳，
 * 与飞的距离无关。
 */

/** 指数缓出的时间常数（毫秒）：进度 = 1 − e^(−t/τ)。 */
export const AGENT_VIEW_FLY_TAU_MS = 120
/** 动画总时长（毫秒）：到这时实测已停稳（1 − e^(−500/120) ≈ 98.4%）。 */
export const AGENT_VIEW_FLY_MS = 500
/** `linear()` 缓动的取样点数（含两端）：每 25 毫秒一个，曲线最陡的开头也足够平滑。 */
const SAMPLES = 21

/**
 * 按实测曲线取样出 CSS `linear()` 缓动（Web Animations 的 `easing` 同样认）。点在时间上等距，
 * 值按 1 − e^(−t/τ) 再除以它在总时长处的值，让终点正好是 1，结束时不跳那剩下的约 1.6%。
 */
export function agentViewFlyEasing(): string {
  const end = 1 - Math.exp(-AGENT_VIEW_FLY_MS / AGENT_VIEW_FLY_TAU_MS)
  const points: string[] = []
  for (let index = 0; index < SAMPLES; index++) {
    const t = (index / (SAMPLES - 1)) * AGENT_VIEW_FLY_MS
    const progress = (1 - Math.exp(-t / AGENT_VIEW_FLY_TAU_MS)) / end
    points.push(progress.toFixed(4))
  }
  return `linear(${points.join(', ')})`
}
