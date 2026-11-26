/** 目标名单会随系统安装变化；优先原选择，不可用时临时退到首项，不覆盖持久偏好。 */
export function resolveOpenTarget<T extends { id: string }>(targets: readonly T[], id: string): T | null {
  return targets.find(target => target.id === id) ?? targets[0] ?? null
}
