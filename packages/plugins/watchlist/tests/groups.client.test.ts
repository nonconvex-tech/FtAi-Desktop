import { describe, expect, it } from 'vitest'
import { moveWatchlistGroup, type WatchlistGroup } from '../src/client/lib/watchlist-groups.ts'

const groups: WatchlistGroup[] = ['a', 'b', 'c'].map((id) => ({ id, name: id, symbols: [] }))
const ids = (list: readonly WatchlistGroup[]) => list.map((group) => group.id)

describe('watchlist group order', () => {
  it('swaps a group with its neighbour without touching the input', () => {
    expect(ids(moveWatchlistGroup(groups, 'b', -1))).toEqual(['b', 'a', 'c'])
    expect(ids(moveWatchlistGroup(groups, 'b', 1))).toEqual(['a', 'c', 'b'])
    expect(ids(groups)).toEqual(['a', 'b', 'c'])
  })

  it('returns the same array at either end or for an unknown id', () => {
    expect(moveWatchlistGroup(groups, 'a', -1)).toBe(groups)
    expect(moveWatchlistGroup(groups, 'c', 1)).toBe(groups)
    expect(moveWatchlistGroup(groups, 'missing', 1)).toBe(groups)
  })
})
