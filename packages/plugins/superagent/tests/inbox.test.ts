import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { INBOX_FILE, inboxEvent, readSourceConfig, subFolders, subSourceFeed } from '../src/sources/inbox.ts'

describe('收件箱', () => {
  it('必填 id 与 text，可选字段不合规时当没给，正文截到 2000 字', () => {
    expect(inboxEvent({ id: ' 1 ', text: 'hi', thread: 't', author: 'a', url: 'ftp://x', at: '2026-11-24T00:00:00Z', priority: 'urgent' }))
      .toEqual({ id: '1', text: 'hi', thread: 't', author: 'a', at: Date.parse('2026-11-24T00:00:00Z') })
    expect(inboxEvent({ id: '2', text: 'x'.repeat(2500), url: 'https://x/y', at: 5, priority: 'low' })).toMatchObject({ text: `${'x'.repeat(2000)}…`, url: 'https://x/y', at: 5, priority: 'low' })
    for (const bad of [null, [], { id: '1' }, { text: 'hi' }, { id: 1, text: 'hi' }, { id: '1', text: '  ' }]) expect(inboxEvent(bad)).toBeNull()
  })
})

describe('收件箱子来源', () => {
  const folder = (config?: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), 'superagent-inbox-'))
    if (config !== undefined) writeFileSync(join(dir, 'source.json'), JSON.stringify(config))
    return dir
  }
  const signal = new AbortController().signal

  it('子文件夹名合规的才算来源；配置缺了用文件夹名，间隔限在 1 到 1440 分钟', async () => {
    const root = mkdtempSync(join(tmpdir(), 'superagent-inbox-root-'))
    for (const name of ['builds', 'done', 'Bad Name', 'mail_2']) mkdirSync(join(root, name))
    writeFileSync(join(root, 'x.jsonl'), '')
    expect(await subFolders(root)).toEqual(['builds', 'mail_2'])
    expect(await readSourceConfig(folder(), 'builds')).toEqual({ name: 'builds', description: null, command: null, intervalMinutes: 5 })
    expect(await readSourceConfig(folder({ name: ' 构建 ', command: ' echo hi ', intervalMinutes: 0 }), 'b')).toEqual({ name: '构建', description: null, command: 'echo hi', intervalMinutes: 1 })
    const long = (await readSourceConfig(folder({ description: ` 读\n${'字'.repeat(200)}` }), 'b')).description!
    expect(long.length).toBe(120)
    expect(long.startsWith('读 字')).toBe(true)
    expect(await readSourceConfig(folder({ name: 3, intervalMinutes: 99999 }), 'b')).toMatchObject({ name: 'b', intervalMinutes: 1440 })
  })

  it('命令按间隔跑，输出一行一条，改了命令下一次就按新的跑；文件照常读', async () => {
    const dir = folder({ name: '构建', command: 'echo \'{"id":"1","text":"build failed"}\'; echo bad', intervalMinutes: 5 })
    writeFileSync(join(dir, 'a.jsonl'), '{"id":"2","text":"from file"}\n')
    let now = Date.now() + 10_000
    const warn = vi.fn()
    const feed = subSourceFeed(dir, 'inbox-builds', '构建', { warn, now: () => now })
    const first = await feed.poll(null, signal, {})
    expect(first.events.map(event => event.id)).toEqual(['1', '2'])
    expect(first.cursor).toEqual({ ranAt: now })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('line 2'))
    // 没到间隔不跑
    now += 60_000
    expect(await feed.poll(first.cursor, signal, {})).toEqual({ events: [], cursor: first.cursor })
    writeFileSync(join(dir, 'source.json'), JSON.stringify({ name: '构建', command: 'echo \'{"id":"3","text":"changed"}\'', intervalMinutes: 5 }))
    now += 5 * 60_000
    expect((await feed.poll(first.cursor, signal, {})).events.map(event => event.id)).toEqual(['3'])
  })

  it('命令失败时抛错，游标不动', async () => {
    const dir = folder({ command: 'exit 3' })
    const feed = subSourceFeed(dir, 'inbox-x', 'x', { warn: vi.fn() })
    await expect(feed.poll({ ranAt: 0 }, signal, {})).rejects.toThrow()
  })

  it('工具写的文件路径不能跳出文件夹或写隐藏文件', () => {
    for (const ok of ['fetch.py', 'lib/util.py', 'state/seen.json']) expect(INBOX_FILE.test(ok)).toBe(true)
    for (const bad of ['../x', 'a/../b', '.env', 'a/.hidden', '/abs', 'a//b', '']) expect(INBOX_FILE.test(bad)).toBe(false)
  })
})
