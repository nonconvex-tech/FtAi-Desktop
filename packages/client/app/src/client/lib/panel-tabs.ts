import type { TabSurface } from '@ftai/plugin-sdk/features'

/** 旧 SDK 的 bottom 仍可用作右栏别名；不让未声明任何位置的标签变得可用。 */
export function supportsSidePanel(surfaces: readonly TabSurface[]): boolean {
  return surfaces.includes('side') || surfaces.includes('bottom')
}

/** 所有会话在读入时归一化，包括尚未打开、尚未注册插件的快照。保留标签对象和审阅等附加状态。 */
export function normalizePanelSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
  if (!('bottom' in snapshot)) return snapshot
  const { bottom, ...side } = snapshot
  if (!bottom || typeof bottom !== 'object' || !('tabs' in bottom) || !Array.isArray(bottom.tabs)) return side
  const tabs = Array.isArray(side.tabs) ? side.tabs : []
  // 右栏有标签时保留它的选中项；仅底部有标签时才继承底部的选择。
  const selected = tabs.length ? side : bottom
  const activeIndex = 'activeIndex' in selected ? selected.activeIndex : 0
  return { ...side, tabs: [...tabs, ...bottom.tabs], activeIndex }
}
