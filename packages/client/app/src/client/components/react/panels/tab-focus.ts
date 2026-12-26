import type { ReactPanels } from '@/stores/react/panels'

/**
 * 标签显示出来时能不能拿走焦点。关掉当前标签由它接替、而用户正在主列里输入时不拿，
 * 否则接着打的字会落进终端或侧聊；其余情况（点它、展开右栏、切会话）照常。
 */
export function mayTakeFocus(panels: ReactPanels, id: string) {
  return !panels.takeSuccession(id) || !document.getElementById('panel-main-view')?.contains(document.activeElement)
}
