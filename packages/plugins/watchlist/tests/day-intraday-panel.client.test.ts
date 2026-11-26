import { describe, expect, it } from 'vitest'
import { clampPanelRect, movePanelRect, panelMinHeight, panelDefaultSize, panelRectOnOpen } from '../src/client/lib/day-intraday-panel.ts'

const viewport = { width: 1000, height: 800 }
const start = { left: 100, top: 100, width: 560, height: 400 }

describe('历史分时浮层的几何', () => {
  it('打开时贴右下角、离边 16px，缺省大小的高度随副图个数走；视口放不下时收小并夹回', () => {
    expect(panelRectOnOpen(0, viewport)).toEqual({ left: 424, top: 384, width: 560, height: 400 })
    expect(panelDefaultSize(2)).toEqual({ width: 560, height: 576 })
    expect(panelRectOnOpen(2, viewport)).toEqual({ left: 424, top: 208, width: 560, height: 576 })
    expect(panelRectOnOpen(0, { width: 500, height: 300 })).toEqual({ left: 16, top: 16, width: 468, height: 280 })
  })
  it('视口比最小尺寸还小时以最小尺寸为准', () => {
    expect(clampPanelRect(start, { width: 300, height: 200 }, panelMinHeight(0)))
      .toMatchObject({ width: 460, height: 280, left: 16, top: 16 })
    expect(panelMinHeight(3)).toBe(472)
  })
  it('拖标题栏只移动不变大小，且不出视口', () => {
    expect(movePanelRect('move', start, 50, 20, viewport, 280)).toEqual({ ...start, left: 150, top: 120 })
    expect(movePanelRect('move', start, 9000, 9000, viewport, 280)).toEqual({ ...start, left: 424, top: 384 })
  })
  it('拖哪条边只动哪条边，对边固定；越过上下限时边停在限值上', () => {
    expect(movePanelRect('e', start, 100, 0, viewport, 280)).toEqual({ ...start, width: 660 })
    // 拖左边变窄：右边不动。
    expect(movePanelRect('w', start, 50, 0, viewport, 280)).toEqual({ ...start, left: 150, width: 510 })
    expect(movePanelRect('w', start, 500, 0, viewport, 280)).toEqual({ ...start, left: 200, width: 460 })
    expect(movePanelRect('n', start, 0, -500, viewport, 280)).toEqual({ ...start, top: 16, height: 484 })
    expect(movePanelRect('se', start, 9000, 9000, viewport, 280)).toEqual({ ...start, width: 884, height: 684 })
  })
})
