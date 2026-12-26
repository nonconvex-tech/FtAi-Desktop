import { useLayoutEffect } from 'react'
import type { PanelSplit } from '@/stores/react/panel-split'
import { useShell } from './useShell'

/**
 * 按主列与右栏的分界线摆放节点。拖宽、缩放窗口与开合动画每一帧都直接写样式，不重渲染组件；每次提交后也摆一次，
 * 绘制前就到位。`live` 为 false 时不摆。
 */
export function usePanelSplit(place: (split: PanelSplit | null) => void, live = true) {
  const { split } = useShell().panels
  useLayoutEffect(() => {
    if (!live) return
    const run = () => place(split.get())
    run()
    return split.subscribe(run)
  })
}
