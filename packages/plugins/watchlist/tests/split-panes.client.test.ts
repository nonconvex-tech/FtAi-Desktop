/** 分栏开合的状态转换：主分栏、详情标签与市场页共用。 */
import { describe, expect, it } from 'vitest'
import { fitSplitPanes, openLeftPane, OPEN_SPLIT_PANES, toggleRightPane } from '../src/client/lib/split-panes.ts'

describe('split panes', () => {
  it('窄窗口自动收起右区并记来源，放得下时自动恢复', () => {
    const hidden = fitSplitPanes(OPEN_SPLIT_PANES, false)
    expect(hidden).toEqual({ left: true, right: false, auto: 'right' })
    expect(fitSplitPanes(hidden, false)).toBe(hidden)
    expect(fitSplitPanes(hidden, true)).toEqual(OPEN_SPLIT_PANES)
  })

  it('用户主动关掉的右区不因窗口变宽擅自出现', () => {
    const closed = toggleRightPane(OPEN_SPLIT_PANES, true)
    expect(closed).toEqual({ left: true, right: false, auto: null })
    expect(fitSplitPanes(closed, true)).toBe(closed)
    expect(toggleRightPane(closed, true)).toEqual(OPEN_SPLIT_PANES)
  })

  it('空间不足时展开右区切到右区独占，来源跟着移到左区；恢复左区时再换回来', () => {
    const hidden = fitSplitPanes(OPEN_SPLIT_PANES, false)
    const rightOnly = toggleRightPane(hidden, false)
    expect(rightOnly).toEqual({ left: false, right: true, auto: 'left' })
    expect(fitSplitPanes(rightOnly, true)).toEqual(OPEN_SPLIT_PANES)
    expect(openLeftPane(rightOnly, false)).toEqual({ left: true, right: false, auto: 'right' })
    expect(openLeftPane(rightOnly, true)).toEqual(OPEN_SPLIT_PANES)
  })

  it('用户关掉右区后在窄窗口切到右区独占，不算系统动作', () => {
    const closed = toggleRightPane(OPEN_SPLIT_PANES, false)
    const rightOnly = toggleRightPane(closed, false)
    expect(rightOnly).toEqual({ left: false, right: true, auto: null })
    expect(fitSplitPanes(rightOnly, true)).toBe(rightOnly)
  })

  it('左区关着时右侧按钮不动，两区都开着时恢复左区不动', () => {
    const rightOnly = { left: false, right: true, auto: null }
    expect(toggleRightPane(rightOnly, true)).toBe(rightOnly)
    expect(openLeftPane(OPEN_SPLIT_PANES, true)).toBe(OPEN_SPLIT_PANES)
  })
})
