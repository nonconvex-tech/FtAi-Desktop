import { describe, expect, it } from 'vitest'
import { gridMove, listMove, nextMiniStop } from '../src/client/lib/mini-keys.ts'

describe('mini window keys', () => {
  it('cycles Tab stops through both pages and the toolbar, group right before the list', () => {
    expect(nextMiniStop('watchlist', false)).toBe('market')
    expect(nextMiniStop('market', false)).toBe('pin')
    expect(nextMiniStop('close', false)).toBe('group')
    expect(nextMiniStop('group', false)).toBe('watchlist')
    expect(nextMiniStop('watchlist', true)).toBe('group')
  })

  it('moves in the list without wrapping and ignores other keys', () => {
    expect(listMove('ArrowDown', 0, 3, 5)).toBe(1)
    expect(listMove('ArrowDown', 2, 3, 5)).toBe(2)
    expect(listMove('ArrowUp', 0, 3, 5)).toBe(0)
    expect(listMove('PageDown', 1, 30, 10)).toBe(11)
    expect(listMove('PageUp', 4, 30, 10)).toBe(0)
    expect(listMove('End', 0, 30, 10)).toBe(29)
    expect(listMove('Enter', 0, 3, 5)).toBeNull()
    expect(listMove('ArrowDown', 0, 0, 5)).toBeNull()
  })

  it('moves in the market grid across sections, keeping the column', () => {
    // 大盘 6 格、行业 4 格、主题 6 格，每行 3 列
    const sections = [6, 4, 6]
    expect(gridMove('ArrowDown', 1, sections)).toBe(4)
    expect(gridMove('ArrowDown', 4, sections)).toBe(7) // 跨到行业第一行
    expect(gridMove('ArrowDown', 8, sections)).toBe(9) // 行业第二行只有 1 格
    expect(gridMove('ArrowDown', 9, sections)).toBe(10) // 再到主题
    expect(gridMove('ArrowUp', 1, sections)).toBe(1)
    expect(gridMove('ArrowRight', 2, sections)).toBe(3)
    expect(gridMove('ArrowLeft', 0, sections)).toBe(0)
    expect(gridMove('End', 0, sections)).toBe(15)
    // 没就绪的块不占位
    expect(gridMove('ArrowDown', 4, [6, 0, 6])).toBe(7)
    expect(gridMove('ArrowDown', 0, [0, 0, 0])).toBeNull()
    expect(gridMove('Enter', 0, sections)).toBeNull()
  })
})
