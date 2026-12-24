import { useEffect, useRef, useState, type RefObject } from 'react'

/** 焦点或选中的文字在里面（正在写评论、拖选了一大段），拆掉会打断用户。 */
function inUse(element: HTMLElement) {
  return element.contains(document.activeElement) || !!getSelection()?.containsNode(element, true)
}

/**
 * 长列表里的一块只在滚到附近时才画：返回现在要不要画，以及上次画出来的高度，滚远后占位用。
 * 占位换成真实内容时高度会变，正在看的位置由浏览器的滚动锚定稳住，不用自己换算滚动偏移。
 */
export function useNear(
  target: RefObject<HTMLElement>,
  { scroller, visible, initial = false, measure }: {
    scroller: RefObject<HTMLElement>
    /** 列表隐藏期间保持原样，不当成滚远了。 */
    visible: boolean
    initial?: boolean
    /** 滚远时量画出来的高度；还没画出内容时返回 0，沿用上次的。 */
    measure(): number
  },
) {
  const [near, setNear] = useState(initial), [height, setHeight] = useState<number>(), latest = useRef(measure)
  latest.current = measure
  useEffect(() => {
    if (!visible) return
    const observer = new IntersectionObserver(records => {
      // 卸载时引用先清空，停止观察要晚一拍，中间还可能来一次通知
      if (!target.current) return
      const { isIntersecting } = records[records.length - 1]!
      if (!isIntersecting) {
        if (inUse(target.current)) return
        const drawn = latest.current()
        if (drawn) setHeight(drawn)
      }
      setNear(isIntersecting)
    }, { root: scroller.current, rootMargin: '600px 0px' })
    observer.observe(target.current!)
    return () => observer.disconnect()
  }, [target, scroller, visible])
  return { near, height }
}
