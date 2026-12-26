import { expect, it } from 'vitest'
import { IDLE_SCOPES, mountedScopes } from '@/components/react/panels/mounted-scopes'
import { emptyScope, type PanelScopeState } from '@/stores/react/panel-state'

const scopes = (...keys: string[]) => new Map(keys.map(key => [key, emptyScope()] as const))
const none = { shown: [], recent: [], pinned: () => false }

it('正显示、正在收起和不能重建的总是留着，不占名额', () => {
  const all = scopes('now', 'leaving', 'live', 'a', 'b', 'c', 'd', 'e'), live = all.get('live')
  const mounted = mountedScopes(all, { shown: ['now', 'leaving', null], recent: ['now', 'a', 'b', 'c', 'd', 'e'], pinned: (scope: PanelScopeState) => scope === live })
  expect([...mounted].sort()).toEqual(['a', 'b', 'c', 'd', 'leaving', 'live', 'now'])
})

it('其余只留最近用过的几个；没用过的补在后面，新打开的优先', () => {
  const all = scopes('a', 'b', 'c', 'd', 'e', 'f')
  expect(mountedScopes(all, none).size).toBe(IDLE_SCOPES)
  expect([...mountedScopes(all, { ...none, recent: ['b', 'a'] })].sort()).toEqual(['a', 'b', 'e', 'f'])
})

it('记着的作用域已经不在了就不算', () => {
  expect([...mountedScopes(scopes('a'), { ...none, shown: ['gone'], recent: ['gone', 'a'] })]).toEqual(['a'])
})
