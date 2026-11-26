// 场景：定时任务等无人值守的轮次操控内置浏览器，不弹画中画。判据之一「本轮由定时任务发起」的纯函数。
import { describe, expect, it } from 'vitest'
import { isScheduledTurn } from '@/lib/agent-view/agent-view-source'
import type { Message } from '@/types'

const message = (patch: Partial<Message>): Message => ({ id: patch.id ?? 'm', sessionId: 'a', role: 'assistant', content: '', createdAt: 1, ...patch })
const scheduleNote = (turnId: string) => message({ id: `schedule-note:${turnId}`, role: 'system', turnId, systemNote: { kind: 'schedule', scheduleIds: ['daily'] } })

describe('本轮由定时任务发起', () => {
  it('这一轮的消息里有定时任务的系统提示行：是', () => {
    const messages = [message({ id: 'u1', role: 'user', turnId: 'a:1' }), scheduleNote('a:2'), message({ id: 'r2', turnId: 'a:2' })]
    expect(isScheduledTurn(messages, 'a:2')).toBe(true)
  })
  it('别的轮次有定时任务提示行、这一轮没有：不是', () => {
    const messages = [scheduleNote('a:1'), message({ id: 'r1', turnId: 'a:1' }), message({ id: 'u2', role: 'user', turnId: 'a:2' })]
    expect(isScheduledTurn(messages, 'a:2')).toBe(false)
  })
  it('这一轮只有子 agent 或其他系统提示行：不是', () => {
    const messages = [
      message({ id: 's1', role: 'system', turnId: 'a:3', systemNote: { kind: 'subAgent', event: 'message', subAgentSessionId: 'sub' } }),
      message({ id: 's2', role: 'system', turnId: 'a:3', systemNote: { kind: 'goalPrompt' } }),
    ]
    expect(isScheduledTurn(messages, 'a:3')).toBe(false)
  })
  it('没有消息、或这一轮的消息还没到：不是', () => {
    expect(isScheduledTurn([], 'a:1')).toBe(false)
    expect(isScheduledTurn([message({ id: 'u1', role: 'user' })], 'a:1')).toBe(false)
  })
})
