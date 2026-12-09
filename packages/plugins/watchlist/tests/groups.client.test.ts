import { describe, expect, it } from 'vitest'
import { groupDragTarget, reorderWatchlistGroup, type WatchlistGroup } from '../src/client/lib/watchlist-groups.ts'

const groups: WatchlistGroup[] = ['a', 'b', 'c'].map((id) => ({ id, name: id, symbols: [] }))
const ids = (list: readonly WatchlistGroup[]) => list.map((group) => group.id)

describe('watchlist group order', () => {
  it('moves a dragged group to its target position without swapping non-adjacent groups', () => {
    expect(ids(reorderWatchlistGroup(groups, 'a', 'c'))).toEqual(['b', 'c', 'a'])
    expect(ids(reorderWatchlistGroup(groups, 'c', 'a'))).toEqual(['c', 'a', 'b'])
    expect(ids(groups)).toEqual(['a', 'b', 'c'])
  })

  it('keeps the same order if the drop is unchanged or a group no longer exists', () => {
    expect(reorderWatchlistGroup(groups, 'a', 'a')).toBe(groups)
    expect(reorderWatchlistGroup(groups, 'a', 'missing')).toBe(groups)
    expect(reorderWatchlistGroup(groups, 'missing', 'a')).toBe(groups)
  })

  it('opens the last slot at the scroll limit even when the dragged label is wider than the last label', () => {
    const items = [{ id: 'a', center: 55 }, { id: 'b', center: 115 }, { id: 'c', center: 145 }]
    expect(groupDragTarget(items, 'a', 110, null)).toBe('a')
    expect(groupDragTarget(items, 'a', 110, 'right')).toBe('c')
    expect(groupDragTarget(items, 'c', 110, 'left')).toBe('a')
    expect(groupDragTarget(items, 'c', 110, 'right')).toBe('c')
  })
})
