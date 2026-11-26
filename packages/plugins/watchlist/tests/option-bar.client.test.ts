import { describe, expect, it } from 'vitest'
import {
  allocateOptionBarWidths,
  fitOptionCount,
  optionBarNaturalWidth,
  swapIntoView,
  toggleBounded,
} from '../src/client/lib/watchlist-option-bar.ts'

describe('watchlist option bar', () => {
  it('自然宽度 = 按钮宽 + 间距 + 边框内距', () => {
    expect(optionBarNaturalWidth([40, 40, 40])).toBe(130)
  })

  it('全部放得下时不留「+」位', () => {
    expect(fitOptionCount([40, 40, 40], 24, 130)).toBe(3)
  })

  it('放不下时先给「+」留位，再尽量多放', () => {
    // 最大 100 → 可用 94：「+」24 → 24+2+40=66 → 再放一个 108>94，只放得下 1 个
    expect(fitOptionCount([40, 40, 40], 24, 100)).toBe(1)
    expect(fitOptionCount([40, 40, 40], 24, 120)).toBe(2)
  })

  it('极窄时一个都放不下，只剩「+」', () => {
    expect(fitOptionCount([40, 40], 24, 40)).toBe(0)
  })

  it('两组都放得下时各取自然宽度', () => {
    expect(allocateOptionBarWidths([100, 150], 400)).toEqual([100, 150])
  })

  it('两组都超过一半时平分', () => {
    // 可分 492，各 246
    expect(allocateOptionBarWidths([400, 500], 500)).toEqual([246, 246])
  })

  it('一组没用满一半，另一组可以超过一半占满剩余宽度', () => {
    // 可分 492：第一组只要 100，第二组拿到 392
    expect(allocateOptionBarWidths([100, 500], 500)).toEqual([100, 392])
    expect(allocateOptionBarWidths([500, 100], 500)).toEqual([392, 100])
  })

  it('只有一组时可占满整行', () => {
    expect(allocateOptionBarWidths([600], 500)).toEqual([500])
  })

  describe('swapIntoView', () => {
    const initial = ['A', 'B', 'C', 'D', 'E', 'F']

    it('菜单里选中的项和按钮框里最右侧的未选中项互换位置', () => {
      // 按钮框 A B C，选中 A；选 E → 和 C 互换，C 去到 E 原来的位置
      expect(swapIntoView(initial, 3, 'E', ['A'])).toEqual(['A', 'B', 'E', 'D', 'C', 'F'])
    })

    it('每次都按当前按钮框重新找最右侧的未选中项，上次换进来的项不再受保护', () => {
      const first = swapIntoView(initial, 3, 'E', ['A'])
      // 选中 E；再选 F → 最右的 E 是选中项，换出 B
      const second = swapIntoView(first, 3, 'F', ['E'])
      expect(second).toEqual(['A', 'F', 'E', 'D', 'C', 'B'])
      // 选中 F；再选 D → E 已不是选中项，现在是最右侧的未选中项，换出 E（而不是 A）
      expect(swapIntoView(second, 3, 'D', ['F'])).toEqual(['A', 'F', 'D', 'E', 'C', 'B'])
    })

    it('再点一次当前选中的菜单项（取消选择）或按钮框里的项时不调换', () => {
      expect(swapIntoView(initial, 3, 'E', ['E'])).toBe(initial)
      expect(swapIntoView(initial, 3, 'B', ['A'])).toBe(initial)
    })

    it('按钮框里没有可换的项（只剩选中项或为空）时不调换', () => {
      expect(swapIntoView(initial, 1, 'E', ['A'])).toBe(initial)
      expect(swapIntoView(initial, 0, 'E', [])).toBe(initial)
    })
  })

  it('多选时按钮框里最右侧的未选中项才会被换出', () => {
    const initial = ['A', 'B', 'C', 'D', 'E', 'F']
    // 按钮框 A B C，A、C 已选 → 换出 B
    expect(swapIntoView(initial, 3, 'E', ['A', 'C'])).toEqual(['A', 'E', 'C', 'D', 'B', 'F'])
    // 按钮框里全是选中项 → 没有可换的项，顺序不变
    expect(swapIntoView(initial, 3, 'E', ['A', 'B', 'C'])).toBe(initial)
  })

  describe('toggleBounded', () => {
    it('未选则追加，已选则取消', () => {
      expect(toggleBounded(['A'], 'B', 5)).toEqual(['A', 'B'])
      expect(toggleBounded(['A', 'B'], 'A', 5)).toEqual(['B'])
    })

    it('满额后再选一个：顶替最后选中的那一项，前面的保留', () => {
      expect(toggleBounded(['A', 'B', 'C', 'D', 'E'], 'F', 5)).toEqual(['A', 'B', 'C', 'D', 'F'])
      // 满额时取消其中一个仍然正常
      expect(toggleBounded(['A', 'B', 'C', 'D', 'E'], 'C', 5)).toEqual(['A', 'B', 'D', 'E'])
    })
  })
})
