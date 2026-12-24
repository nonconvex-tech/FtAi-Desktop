import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'

/** 离列表上下边缘多近开始自动滚动，以及每帧最多滚多少。 */
const EDGE = 32, MAX_STEP = 16

/**
 * 按住行号旁的加号拖选一段差异行。指针会移出按下的那一行甚至整个面板，所以监听窗口、按坐标找终点；
 * 靠近列表上下边缘时自动滚动。松开时交出起止两行，隐藏或卸载时取消。
 */
export function useDiffRange({ root, scroller, visible, onPick }: {
  /** 行所在的容器，行以 `data-review-row` 标出下标。 */
  root: RefObject<HTMLElement>
  scroller: RefObject<HTMLElement>
  visible: boolean
  onPick(start: number, end: number): void
}) {
  // 起点与当前终点，未排序：终点那一行在拖动中显示加号
  const [range, setRange] = useState<{ start: number; end: number } | null>(null), cancel = useRef(() => {}), latest = useRef(onPick)
  latest.current = onPick
  useEffect(() => () => cancel.current(), [visible])

  function start(event: ReactPointerEvent, index: number) {
    if (event.button !== 0) return
    event.preventDefault()
    cancel.current()
    const controller = new AbortController(), { signal } = controller
    let { clientX: x, clientY: y } = event, end = index, frame = 0
    const stop = () => { cancelAnimationFrame(frame); controller.abort(); setRange(null) }
    const locate = () => {
      const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-review-row]')
      if (!row || !root.current!.contains(row) || Number(row.dataset.reviewRow) === end) return
      end = Number(row.dataset.reviewRow)
      setRange({ start: index, end })
    }
    const scroll = () => {
      const list = scroller.current!, { top, bottom } = list.getBoundingClientRect()
      const past = y < top + EDGE ? y - top - EDGE : Math.max(0, y - bottom + EDGE)
      if (past) { list.scrollTop += Math.max(-MAX_STEP, Math.min(MAX_STEP, past / 2)); locate() }
      frame = requestAnimationFrame(scroll)
    }
    window.addEventListener('pointermove', move => { x = move.clientX; y = move.clientY; locate() }, { signal })
    window.addEventListener('pointerup', () => { stop(); latest.current(index, end) }, { signal })
    window.addEventListener('pointercancel', stop, { signal })
    cancel.current = stop
    setRange({ start: index, end: index })
    frame = requestAnimationFrame(scroll)
  }
  return { range, start }
}
