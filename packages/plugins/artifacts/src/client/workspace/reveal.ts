import { useEffect, useRef, type RefObject } from 'react'
import { prefersReducedMotion } from './motion.ts'

/**
 * 让当前项完整可见需要的滚动位置；已完整可见时返回 null（不动）。
 * `item.top` 是项在滚动内容里的偏移；项比视口高时对齐顶边。
 */
export function revealScrollTop(
  view: { readonly scrollTop: number; readonly height: number },
  item: { readonly top: number; readonly height: number },
  margin = 8,
): number | null {
  const top = item.top - margin
  const bottom = item.top + item.height + margin
  let next: number | null = null
  if (top < view.scrollTop) next = Math.max(0, top)
  else if (bottom > view.scrollTop + view.height) next = Math.max(0, Math.min(top, bottom - view.height))
  return next === view.scrollTop ? null : next
}

function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY
    if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) return node
  }
  return null
}

/**
 * 把元素滚进它所在列表的可见区。只滚最近的那个可滚动容器，不用 `scrollIntoView`：
 * 后者会连带滚动 `overflow: hidden` 的祖先（面板根、聊天区），整页错位。
 */
export function revealInScrollParent(element: HTMLElement | null, smooth: boolean): void {
  if (!element) return
  const view = scrollParent(element)
  if (!view) return
  const viewRect = view.getBoundingClientRect()
  const itemRect = element.getBoundingClientRect()
  const next = revealScrollTop(
    { scrollTop: view.scrollTop, height: view.clientHeight },
    { top: itemRect.top - viewRect.top + view.scrollTop, height: itemRect.height },
  )
  if (next === null) return
  view.scrollTo({ top: next, behavior: smooth && !prefersReducedMotion() ? 'smooth' : 'auto' })
}

/**
 * 列表的当前项（`key` 标识）变化时把它滚进可见区。
 * 列表刚出现时直接定位，之后切换才平滑滚动；`visible` 为假（列表收起）时不动。
 */
export function useRevealActive(target: RefObject<HTMLElement | null>, key: string | null, visible: boolean): void {
  const shownRef = useRef(false)
  useEffect(() => {
    if (!visible) {
      shownRef.current = false
      return
    }
    if (key !== null) revealInScrollParent(target.current, shownRef.current)
    shownRef.current = true
  }, [key, target, visible])
}
