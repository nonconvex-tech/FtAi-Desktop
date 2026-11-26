import { expect, it } from 'vitest'
import { gitStatusCode, isAdditionCode, reviewStatusCode, reviewStatusTone, reviewTreeRows } from '@/lib/review-tree'

it('过滤树按目录排序、收起的目录不展开子项，工作区外文件不进树', () => {
  const files = [{ path: '/repo/src/b.ts', code: 'M' }, { path: '/repo/a.ts', code: 'A' }, { path: '/other/out.ts', code: 'D' }]
  expect(reviewTreeRows(files, '/repo', new Set()).map(r => [r.name, r.depth, r.code])).toEqual([['src', 0, undefined], ['b.ts', 1, 'M'], ['a.ts', 0, 'A']])
  expect(reviewTreeRows(files, '/repo/', new Set(['/repo/src'])).map(r => r.name)).toEqual(['src', 'a.ts'])
  expect(reviewTreeRows(files, '', new Set())).toEqual([])
})

it('状态字母按新增、删除、冲突、修改分配语义色', () => {
  expect(['A', '?', 'D', 'AD', 'U', 'M', 'R'].map(reviewStatusTone)).toEqual(['text-success', 'text-success', 'text-destructive', 'text-destructive', 'text-warning', 'text-info', 'text-info'])
})

it('状态字母：冲突记 U、未跟踪记 A、空白按修改；新增类不提供丢弃', () => {
  const entry = { path: 'a', oldPath: null, indexStatus: 'M', worktreeStatus: ' ', staged: true, unstaged: true, untracked: false, conflicted: false }
  expect([gitStatusCode(entry, true), gitStatusCode(entry, false), gitStatusCode({ ...entry, untracked: true }, false), gitStatusCode({ ...entry, conflicted: true }, true)]).toEqual(['M', 'M', 'A', 'U'])
  expect(['?', ' ', 'D', 'R'].map(reviewStatusCode)).toEqual(['A', 'M', 'D', 'R'])
  expect(['A', '?', 'AM', 'M', 'D'].map(isAdditionCode)).toEqual([true, true, true, false, false])
})
