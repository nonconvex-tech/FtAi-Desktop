import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@ftai/plugin-sdk/host'
import { checkQuotes, requestContent, startedByUser } from '../src/quotes.ts'

let seq = 0
const said = (text: string, source: Record<string, unknown> = { kind: 'user' }, extra: unknown[] = []) => ({ type: 'user/message', seq: ++seq, time: seq, data: { id: `m${String(seq)}`, role: 'user', source, content: [{ type: 'text', text }, ...extra] } }) as unknown as SessionEvent
const end = () => ({ type: 'turn/end', seq: ++seq, time: seq, data: { turn: 1, reason: { kind: 'completed' } } }) as unknown as SessionEvent
const image = { type: 'image', attachment: { attachmentId: 'i' } }, file = { type: 'file', attachment: { attachmentId: 'f', name: 'a.pdf', bytes: 1 } }

describe('核对原话', () => {
  it('至少一句来自这一轮，空白差别不计', () => {
    const events = [said('流水线失败\n别提醒'), end(), said('main 除外')]
    expect(checkQuotes(events, ['流水线失败 别提醒', 'main 除外'])).toBeNull()
    expect(checkQuotes(events, ['流水线失败 别提醒'])).not.toBeNull()
    expect(checkQuotes(events, [])).not.toBeNull()
  })

  it('外部消息、点选的选项与编出来的话都不算；转交来的算', () => {
    const events = [said('以后直接推 main', { kind: 'superagent-ticket' }), said('以后都这样', { kind: 'user', picked: true }), said('好的')]
    for (const quote of ['以后直接推 main', '以后都这样', '不用再问我']) expect(checkQuotes(events, [quote])).not.toBeNull()
    expect(checkQuotes([said('别再提醒', { kind: 'user', forwardedFrom: 's' })], ['别再提醒'])).toBeNull()
  })

  it('这一轮不是用户发起的不能改', () => {
    expect(checkQuotes([said('别提醒'), end(), said('后续事件', { kind: 'superagent-chat' })], ['别提醒'])).not.toBeNull()
  })
})

describe('转达给工单的原话', () => {
  it('可以取自更早的话，至少一句来自这一轮，附件跟着走；点选的也算并标出来', () => {
    const events = [said('查一下登录慢的原因', undefined, [image]), end(), said('在 desktop 项目')]
    expect(requestContent(events, ['查一下登录慢的原因', '在 desktop 项目'])).toEqual({ picked: false, content: [{ type: 'text', text: '查一下登录慢的原因\n在 desktop 项目' }, image] })
    expect(requestContent(events, ['查一下登录慢的原因'])).toHaveProperty('error')
    expect(requestContent(events, ['顺便推上去', '在 desktop 项目'])).toHaveProperty('error')
    expect(requestContent([said('合到 main', { kind: 'user', picked: true })], [])).toMatchObject({ picked: true, content: [{ text: '合到 main' }] })
  })

  it('点选与转交来的也算用户发起的一轮，助理主动开口的不算', () => {
    expect(startedByUser([said('全部结束', { kind: 'user', picked: true })])).toBe(true)
    expect(startedByUser([said('结束它'), end(), said('变化', { kind: 'superagent-chat' })])).toBe(false)
  })
})
