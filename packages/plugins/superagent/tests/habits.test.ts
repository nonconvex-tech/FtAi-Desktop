import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HABIT_CHARS, HABITS_MAX, HabitsRefused, HabitStore, keepHabits, type HabitKind } from '../src/habits.ts'

const offered = new Set(['a', 'b', 'c', 'd'])
const entry = (text: string, tickets = ['a', 'b', 'c'], kind: HabitKind = 'work') => ({ kind, text, tickets })

describe('模型交回的清单怎么存', () => {
  it('不是做事方式的丢掉，不看它合不合规', () => {
    expect(keepHabits([entry('改动小'), entry('直接推送', ['a'], 'permission'), entry('群聊不提醒', [], 'attention'), entry('在三楼', ['x'], 'fact')], [], offered)).toEqual(['改动小'])
  })

  it('新写的要三张不同的、列出过的工单', () => {
    for (const tickets of [['a', 'b'], ['a', 'a', 'b'], ['a', 'b', 'x']]) expect(() => keepHabits([entry('改动小', tickets)], [], offered), tickets.join()).toThrow(HabitsRefused)
  })

  it('沿用的保持原文，没列的去掉；改写与合并都要依据', () => {
    const before = ['注释用英文', '附截图', '改界面要截图']
    expect(keepHabits([entry('换了说法', ['k2'])], before, offered)).toEqual(['附截图'])
    expect(keepHabits([entry('注释用中文', ['k1', 'a', 'b', 'c'])], before, offered)).toEqual(['注释用中文'])
    expect(() => keepHabits([entry('注释用中文', ['k1', 'a'])], before, offered)).toThrow(HabitsRefused)
    expect(keepHabits([entry('改界面附截图', ['k2', 'k3', 'a', 'b', 'c'])], before, offered)).toEqual(['改界面附截图'])
    expect(() => keepHabits([entry('改界面附截图', ['k2', 'k3'])], before, offered)).toThrow(HabitsRefused)
    expect(() => keepHabits([entry('x', ['k9'])], before, offered)).toThrow(HabitsRefused)
  })

  it('太长、太多时整份拒绝', () => {
    expect(() => keepHabits([entry('好'), entry('字'.repeat(HABIT_CHARS + 1))], [], offered)).toThrow(HabitsRefused)
    expect(() => keepHabits(Array.from({ length: HABITS_MAX + 1 }, (_, index) => entry(`第 ${String(index)} 条`)), [], offered)).toThrow(HabitsRefused)
  })
})

describe('存盘', () => {
  it('按账户分开；没有当作没有；坏了的留一份再当作没有；一时读不了的不动它', async () => {
    const root = mkdtempSync(join(tmpdir(), 'superagent-habits-')), store = new HabitStore(root)
    await store.write('a', ['改动小'])
    expect([await store.read('a'), await store.read('b')]).toEqual([['改动小'], []])
    mkdirSync(join(root, 'b'))
    writeFileSync(join(root, 'b', 'habits.json'), '{')
    expect(await store.read('b')).toEqual([])
    const [left, ...rest] = readdirSync(join(root, 'b'))
    expect([readFileSync(join(root, 'b', left!), 'utf8'), rest]).toEqual(['{', []])
    mkdirSync(join(root, 'c', 'habits.json'), { recursive: true })
    await expect(store.read('c')).rejects.toThrow()
  })
})
