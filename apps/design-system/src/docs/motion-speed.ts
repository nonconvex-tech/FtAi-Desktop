/** 动效时长 token 的基准值（毫秒），与 tokens.css 保持一致；慢放时按倍数改写这些变量。 */
export const DURATIONS = {
  "--duration-press": 60,
  "--duration-fast": 100,
  "--duration-base": 160,
  "--duration-moderate": 220,
  "--duration-slow": 300,
  "--duration-slower": 450,
} as const

/** 把全部时长 token 乘以 factor 写到 <html> 上，弹层门户里的内容也一起慢放。factor 为 1 时还原。 */
export function applyMotionSpeed(factor: number) {
  const root = document.documentElement
  for (const [name, ms] of Object.entries(DURATIONS)) {
    if (factor === 1) root.style.removeProperty(name)
    else root.style.setProperty(name, `${ms * factor}ms`)
  }
}
