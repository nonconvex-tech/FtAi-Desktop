/**
 * 实时行情源按覆盖的交易所分组，代码按后缀分到第一个覆盖它的组。
 */
import { describe, expect, it } from 'vitest'
import { assignToGroups, groupSources } from '../src/source-groups.ts'

const source = (id: string, exchanges: string[]) => ({ id, url: `wss://${id}.test/ws`, caPem: 'CA', exchanges })

describe('行情源分组', () => {
  it('覆盖范围相同的源为一组，组内保持下发顺序；组按第一个源的顺序排列', () => {
    const groups = groupSources([source('a', ['SZ', 'SH']), source('b', ['XX']), source('c', ['SH', 'SZ', 'SH'])])
    expect(groups.map((group) => [group.key, group.sources.map((item) => item.id)])).toEqual([
      ['SH,SZ', ['a', 'c']],
      ['XX', ['b']],
    ])
  })

  it('代码按后缀（不分大小写）进第一个覆盖它的组，没有组覆盖的不订阅', () => {
    const groups = groupSources([source('a', ['SH', 'SZ']), source('b', ['SZ', 'BJ'])])
    const assigned = assignToGroups(groups, ['600000.SH', '000001.sz', '830799.BJ', '00700.HK', 'bad'])
    expect(Object.fromEntries(assigned)).toEqual({ 'SH,SZ': ['600000.SH', '000001.sz'], 'BJ,SZ': ['830799.BJ'] })
  })
})
