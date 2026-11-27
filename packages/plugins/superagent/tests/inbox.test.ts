import { mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { INBOX_MAX_BYTES, inboxEvent, inboxFeed } from '../src/sources/inbox.ts'

describe('收件箱', () => {
  it('必填 id 与 text，可选字段不合规时当没给，正文截到 2000 字', () => {
    expect(inboxEvent({ id: ' 1 ', text: 'hi', thread: 't', author: 'a', url: 'ftp://x', at: '2026-11-24T00:00:00Z', priority: 'urgent' }))
      .toEqual({ id: '1', text: 'hi', thread: 't', author: 'a', at: Date.parse('2026-11-24T00:00:00Z') })
    expect(inboxEvent({ id: '2', text: 'x'.repeat(2500), url: 'https://x/y', at: 5, priority: 'low' })).toMatchObject({ text: `${'x'.repeat(2000)}…`, url: 'https://x/y', at: 5, priority: 'low' })
    for (const bad of [null, [], { id: '1' }, { text: 'hi' }, { id: 1, text: 'hi' }, { id: '1', text: '  ' }]) expect(inboxEvent(bad)).toBeNull()
  })

  it('读完的文件移进 done，坏行只记日志，刚改过与过大的文件不读，done 里超过 7 天的删掉', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'superagent-inbox-'))
    const warn = vi.fn()
    let now = Date.now() + 10_000
    const feed = inboxFeed(dir, warn, () => now)
    await writeFile(join(dir, 'a.jsonl'), '{"id":"1","text":"一"}\nnot json\n\n{"id":"2"}\n{"id":"3","text":"三","priority":"low"}\n')
    await writeFile(join(dir, 'big.jsonl'), 'x'.repeat(INBOX_MAX_BYTES + 1))
    await writeFile(join(dir, 'notes.txt'), 'ignored')
    const first = await feed.poll(null, new AbortController().signal, {})
    expect(first.events.map(event => event.id)).toEqual(['1', '3'])
    expect(warn.mock.calls.map(([line]) => line)).toEqual([
      'superagent: inbox a.jsonl:2 is not a valid message, skipped',
      'superagent: inbox a.jsonl:4 is not a valid message, skipped',
      'superagent: inbox big.jsonl is larger than 1 MB, skipped',
    ])
    expect((await readdir(dir)).sort()).toEqual(['big.jsonl', 'done', 'notes.txt'])
    expect(await readdir(join(dir, 'done'))).toEqual([`${now}-a.jsonl`])
    // 刚写的文件这一轮不读；过大的文件只记一次
    now = Date.now()
    await writeFile(join(dir, 'b.jsonl'), '{"id":"4","text":"四"}\n')
    expect((await feed.poll(null, new AbortController().signal, {})).events).toEqual([])
    expect(warn).toHaveBeenCalledTimes(3)
    now = Date.now() + 8 * 86_400_000
    expect((await feed.poll(null, new AbortController().signal, {})).events.map(event => event.id)).toEqual(['4'])
    expect(await readdir(join(dir, 'done'))).toEqual([`${now}-b.jsonl`])
  })
})
