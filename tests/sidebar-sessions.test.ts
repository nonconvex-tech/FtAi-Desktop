// @vitest-environment jsdom
import { expect, test } from 'vitest'
import {
  aggregate,
  attentionRank,
  countsForAttention,
  endedInError,
  groupByDay,
  isUnread,
  rangeBetween,
  sessionStatus,
  splitByDay,
  stepIn
} from '@/lib/sidebar-sessions'
import { comboFromEvent, CORE_KEYBINDINGS } from '@/lib/keybinding-utils'
import { readStateOf } from '@/services/rust/session-catalog'

const none = { approval: false, question: false, error: false, running: false, unread: false }

test('一行只显示一种状态：待输入 > 待审批 > 出错 > 运行中 > 未读 > 空闲（对齐 Codex）', () => {
  expect(sessionStatus({ ...none, question: true, approval: true, running: true })).toBe('question')
  expect(sessionStatus({ ...none, approval: true, error: true })).toBe('approval')
  expect(sessionStatus({ ...none, error: true, running: true, unread: true })).toBe('error')
  expect(sessionStatus({ ...none, running: true, unread: true })).toBe('running')
  expect(sessionStatus({ ...none, unread: true })).toBe('unread')
  expect(sessionStatus(none)).toBe('idle')
  // 头部数字不计运行中；「需要处理」里待输入排在待审批之前、未读排在运行中之前
  expect(countsForAttention('running')).toBe(false)
  expect(countsForAttention('unread')).toBe(true)
  expect(attentionRank('question')).toBeLessThan(attentionRank('approval'))
  expect(attentionRank('unread')).toBeLessThan(attentionRank('running'))
})

test('折叠后的聚合直接返回最高优先级状态（待输入 > 待审批 > 出错 > 运行中 > 未读），没连上的设备不算', () => {
  const s = (status: Parameters<typeof aggregate>[0] extends Iterable<infer T> ? T : never) => status
  expect(aggregate([s({ status: 'running', offline: false }), s({ status: 'approval', offline: false }), s({ status: 'error', offline: false })])).toBe('approval')
  expect(aggregate([s({ status: 'approval', offline: false }), s({ status: 'question', offline: false })])).toBe('question')
  expect(aggregate([s({ status: 'running', offline: false }), s({ status: 'unread', offline: false })])).toBe('running')
  expect(aggregate([s({ status: 'unread', offline: false })])).toBe('unread')
  expect(aggregate([s({ status: 'approval', offline: true })])).toBeNull()
})

test('Shift 范围是锚点到目标的闭区间，跳过不能选的；锚点不在可见行里时只选目标', () => {
  const order = ['a', 'b', 'c', 'd', 'e']
  expect(rangeBetween(order, 'd', 'b', () => true)).toEqual(['b', 'c', 'd'])
  expect(rangeBetween(order, 'a', 'c', (id) => id !== 'b')).toEqual(['a', 'c'])
  expect(rangeBetween(order, 'gone', 'c', () => true)).toEqual(['c'])
})

test('上一条、下一条首尾相接；当前会话不在可见行里时从头或尾开始', () => {
  expect(stepIn(['a', 'b', 'c'], 'c', 1)).toBe('a')
  expect(stepIn(['a', 'b', 'c'], 'a', -1)).toBe('c')
  expect(stepIn(['a', 'b', 'c'], 'x', 1)).toBe('a')
  expect(stepIn(['a', 'b', 'c'], null, -1)).toBe('c')
  expect(stepIn([], 'a', 1)).toBeNull()
})

test('按本地日分到今天、昨天、更早；需要处理视图另把近一周按星期几分桶', () => {
  const now = new Date(2026, 10, 19, 15).getTime()
  const days = splitByDay(
    [{ updatedAt: new Date(2026, 10, 19, 1).getTime() }, { updatedAt: new Date(2026, 10, 18, 23).getTime() }, { updatedAt: new Date(2026, 10, 10).getTime() }],
    now
  )
  expect([days.today.length, days.yesterday.length, days.earlier.length]).toEqual([1, 1, 1])

  const grouped = groupByDay(
    [
      { id: 't', updatedAt: new Date(2026, 10, 19, 1).getTime() },
      { id: 'y', updatedAt: new Date(2026, 10, 18, 23).getTime() },
      { id: 'w', updatedAt: new Date(2026, 10, 16, 10).getTime() },
      { id: 'e', updatedAt: new Date(2026, 10, 10, 10).getTime() }
    ],
    now
  )
  expect(grouped.map((g) => g.kind)).toEqual(['today', 'yesterday', 'weekday', 'earlier'])
})

test('方括号按物理键取：mac 上 Option+[ 的 e.key 是「“」，仍序列化成 [', () => {
  expect(comboFromEvent(new KeyboardEvent('keydown', { key: '“', code: 'BracketLeft', ctrlKey: true, altKey: true }))).toBe('mod+alt+[')
  // 新快捷键的默认键互不冲突，也不与已有的撞
  const keys = CORE_KEYBINDINGS.map((binding) => binding.defaultKeys)
  expect(new Set(keys).size).toBe(keys.length)
})

test('未读：手动标的，或最近一轮结束得比已读晚；用户停下的一轮不算；宿主不记已读时不算。出错是未读且以错误结束', () => {
  const state = (reason: string, at: number, readAt: number, markedUnread = false) => ({ lastTurnEnd: { at, reason }, readAt, markedUnread })
  expect(isUnread(state('completed', 5, 4))).toBe(true)
  expect(isUnread(state('completed', 5, 5))).toBe(false)
  expect(isUnread(state('aborted', 5, 4))).toBe(false)
  expect(isUnread(state('interrupted', 5, 4))).toBe(true)
  expect(isUnread({ lastTurnEnd: null, readAt: 0, markedUnread: true })).toBe(true)
  expect(isUnread(undefined)).toBe(false)
  expect(endedInError(state('error', 5, 4))).toBe(true)
  expect(endedInError(state('error', 5, 6))).toBe(false)
})

test('宿主的已读状态：没有记录的按开始记已读的时间算；旧版宿主（登记或目录行缺列）没有', () => {
  const workspaces = { readSince: 100, readStates: { a: { readAt: 300, markedUnread: true } } }
  expect(readStateOf(workspaces, { id: 'a', lastTurnEnd: { at: 200, reason: 'completed' } })).toEqual({ lastTurnEnd: { at: 200, reason: 'completed' }, readAt: 300, markedUnread: true })
  expect(readStateOf(workspaces, { id: 'b', lastTurnEnd: null })).toEqual({ lastTurnEnd: null, readAt: 100, markedUnread: false })
  expect(readStateOf({}, { id: 'a', lastTurnEnd: null })).toBeUndefined()
  expect(readStateOf(workspaces, { id: 'a' })).toBeUndefined()
})
