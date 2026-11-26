/**
 * 将 MCP App 表面壳节点原子迁移到目标宿主容器：
 * 1. 两端都已接入同一文档树且运行时支持 `moveBefore`（Chromium 133+ / Electron 35+）时，
 *    调用原子搬迁，避免跨父节点移动触发 `<iframe>` 重载与内部状态丢失；
 * 2. 首次挂载（节点尚未接入文档）或测试环境（jsdom）不支持 `moveBefore` 时回退 `appendChild`。
 */
export function moveMcpAppNode(target: HTMLElement, node: HTMLElement): void {
  if (node === target || node.parentNode === target || node.contains(target)) return
  if (
    typeof target.moveBefore === 'function' &&
    node.isConnected &&
    target.isConnected &&
    node.getRootNode() === target.getRootNode()
  ) {
    target.moveBefore(node, null)
    return
  }
  target.appendChild(node)
}

/** 宿主是否处于断连、隐藏或不可交互子树中；此时应把表面迁回离屏保活仓，防止零尺寸重排。 */
export function isMcpAppHostHidden(element: HTMLElement | undefined): boolean {
  return !element?.isConnected || !!element.closest('[hidden],[inert]')
}

/**
 * 查找内联锚点所属的最近纵向滚动容器（如 `.react-chat-scroll-host`），
 * 供 `IntersectionObserver` 作为精确裁剪视口使用，避免按整窗高度误判可见性。
 */
export function findMcpAppScrollHost(element: HTMLElement | undefined): HTMLElement | null {
  if (!element?.isConnected || typeof getComputedStyle !== 'function') return null
  const doc = element.ownerDocument
  for (let node: HTMLElement | null = element.parentElement; node; node = node.parentElement) {
    if (node === doc.documentElement || node === doc.body) break
    const style = getComputedStyle(node)
    if (/(auto|scroll|overlay)/.test(style.overflowY)) return node
  }
  return null
}

/**
 * 首次挂载时做一次静态视口可见性判定，后续全部交给 `IntersectionObserver`，滚动期间不再读布局。
 */
export function isMcpAppHostInView(element: HTMLElement, scrollHost: HTMLElement | null): boolean {
  if (isMcpAppHostHidden(element)) return false
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  const viewport = scrollHost
    ? scrollHost.getBoundingClientRect()
    : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
  return rect.bottom > viewport.top && rect.top < viewport.bottom && rect.right > viewport.left && rect.left < viewport.right
}
