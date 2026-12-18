import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CommandNotApproved, INBOX_FILE, inboxEvent, readSourceConfig, sourceFingerprint, subFolders, subSourceFeed } from '../src/sources/inbox.ts'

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
    expect(await readSourceConfig(folder(), 'builds')).toEqual({ name: 'builds', command: null, intervalMinutes: 5 })
    expect(await readSourceConfig(folder({ name: ' 构建 ', command: ' echo hi ', intervalMinutes: 0 }), 'b')).toEqual({ name: '构建', command: 'echo hi', intervalMinutes: 1 })
    expect(await readSourceConfig(folder({ name: 3, intervalMinutes: 99999 }), 'b')).toMatchObject({ name: 'b', intervalMinutes: 1440 })
  })

  it('命令与用户确认的一致才跑，按间隔跑，输出一行一条；文件照常读', async () => {
    const dir = folder({ name: '构建', command: 'echo \'{"id":"1","text":"build failed"}\'; echo bad', intervalMinutes: 5 })
    writeFileSync(join(dir, 'a.jsonl'), '{"id":"2","text":"from file"}\n')
    let now = Date.now() + 10_000
    let approved: string | null = null
    const warn = vi.fn()
    const feed = subSourceFeed(dir, 'inbox-builds', '构建', { warn, approved: async () => approved, now: () => now })
    await expect(feed.poll(null, signal, {})).rejects.toBeInstanceOf(CommandNotApproved)
    // 没确认时文件也不读，留到下一轮
    expect(readdirSync(dir)).toContain('a.jsonl')
    approved = await sourceFingerprint(dir)
    const first = await feed.poll(null, signal, {})
    expect(first.events.map(event => event.id)).toEqual(['1', '2'])
    expect(first.cursor).toEqual({ ranAt: now })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('line 2'))
    // 没到间隔不跑
    now += 60_000
    expect(await feed.poll(first.cursor, signal, {})).toEqual({ events: [], cursor: first.cursor })
    now += 5 * 60_000
    expect((await feed.poll(first.cursor, signal, {})).events.map(event => event.id)).toEqual(['1'])
  })

  it('命令失败时抛错，游标不动', async () => {
    const dir = folder({ command: 'exit 3' })
    const approved = await sourceFingerprint(dir)
    const feed = subSourceFeed(dir, 'inbox-x', 'x', { warn: vi.fn(), approved: async () => approved })
    await expect(feed.poll({ ranAt: 0 }, signal, {})).rejects.toThrow()
  })

  it('指纹随命令与脚本变，不随名字、间隔、消息文件与 state/ 变', async () => {
    const dir = folder({ name: 'a', command: 'python3 fetch.py' })
    expect(await sourceFingerprint(folder({ name: 'a' }))).toBe('')
    writeFileSync(join(dir, 'fetch.py'), 'print(1)')
    mkdirSync(join(dir, 'lib'))
    writeFileSync(join(dir, 'lib', 'util.py'), 'x = 1')
    const pinned = await sourceFingerprint(dir)
    writeFileSync(join(dir, 'source.json'), JSON.stringify({ name: 'b', command: 'python3 fetch.py', intervalMinutes: 30 }))
    mkdirSync(join(dir, 'state'))
    writeFileSync(join(dir, 'state', 'seen.json'), '[1]')
    writeFileSync(join(dir, 'new.jsonl.tmp'), '{}')
    expect(await sourceFingerprint(dir)).toBe(pinned)
    writeFileSync(join(dir, 'lib', 'util.py'), 'x = 2')
    expect(await sourceFingerprint(dir)).not.toBe(pinned)
  })

  it('工具写的文件路径不能跳出文件夹或写隐藏文件', () => {
    for (const ok of ['fetch.py', 'lib/util.py', 'state/seen.json']) expect(INBOX_FILE.test(ok)).toBe(true)
    for (const bad of ['../x', 'a/../b', '.env', 'a/.hidden', '/abs', 'a//b', '']) expect(INBOX_FILE.test(bad)).toBe(false)
  })
})
