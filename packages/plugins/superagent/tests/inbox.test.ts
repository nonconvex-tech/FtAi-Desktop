import { describe, expect, it } from 'vitest'
import { inboxEvent } from '../src/sources/inbox.ts'

describe('收件箱', () => {
  it('必填 id 与 text，可选字段不合规时当没给，正文截到 2000 字', () => {
    expect(inboxEvent({ id: ' 1 ', text: 'hi', thread: 't', author: 'a', url: 'ftp://x', at: '2026-11-24T00:00:00Z', priority: 'urgent' }))
      .toEqual({ id: '1', text: 'hi', thread: 't', author: 'a', at: Date.parse('2026-11-24T00:00:00Z') })
    expect(inboxEvent({ id: '2', text: 'x'.repeat(2500), url: 'https://x/y', at: 5, priority: 'low' })).toMatchObject({ text: `${'x'.repeat(2000)}…`, url: 'https://x/y', at: 5, priority: 'low' })
    for (const bad of [null, [], { id: '1' }, { text: 'hi' }, { id: 1, text: 'hi' }, { id: '1', text: '  ' }]) expect(inboxEvent(bad)).toBeNull()
  })
})
