import type { ReadingPosition } from '@/stores/react/workbench'

/**
 * 记下滚动容器的位置，重新挂载时回到上次的地方。内容可能陆续长出来（图片、分页），够高了才放得下；
 * 这期间用户自己动了就听用户的。返回停止记录的函数。
 */
export function keepScroll(node: HTMLElement, reading: ReadingPosition) {
  const listening = new AbortController(),
    { signal } = listening,
    target = reading.scroll as { top: number; left: number } | undefined
  let restoring = !!target
  const restore = () => {
    if (!restoring) return
    node.scrollTop = target!.top
    node.scrollLeft = target!.left
    if (Math.abs(node.scrollTop - target!.top) <= 1) done()
  }
  const growth = new ResizeObserver(restore),
    done = () => {
      restoring = false
      growth.disconnect()
    }
  for (const type of ['wheel', 'pointerdown', 'keydown']) node.addEventListener(type, done, { signal, passive: true })
  node.addEventListener(
    'scroll',
    () => {
      if (!restoring) reading.scroll = { top: node.scrollTop, left: node.scrollLeft }
    },
    { signal, passive: true }
  )
  restore()
  if (restoring) for (const child of node.children) growth.observe(child)
  return () => {
    listening.abort()
    growth.disconnect()
  }
}
