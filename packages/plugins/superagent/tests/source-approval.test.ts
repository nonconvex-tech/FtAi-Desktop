import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from 'cordis'
import { Feeds } from '../src/feeds.ts'
import { CommandNotApproved, sourceFingerprint, subSourceFeed } from '../src/sources/inbox.ts'
import { patchState, state } from '../src/store.ts'
import { memoryStore } from './memory-store.ts'

const source = (command: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-approval-'))
  writeFileSync(join(dir, 'source.json'), JSON.stringify({ name: 'Builds', command }))
  return dir
}

describe('自定义来源的修改确认', () => {
  it('指纹随命令与脚本变，不随名字、间隔、消息文件与 state/ 变', async () => {
    const dir = source('python3 fetch.py')
    writeFileSync(join(dir, 'fetch.py'), 'print(1)')
    mkdirSync(join(dir, 'lib'))
    writeFileSync(join(dir, 'lib', 'util.py'), 'x = 1')
    const pinned = await sourceFingerprint(dir)
    writeFileSync(join(dir, 'source.json'), JSON.stringify({ name: 'b', description: 'd', command: 'python3 fetch.py', intervalMinutes: 30 }))
    mkdirSync(join(dir, 'state'))
    writeFileSync(join(dir, 'state', 'seen.json'), '[1]')
    writeFileSync(join(dir, 'new.jsonl.tmp'), '{}')
    expect(await sourceFingerprint(dir)).toBe(pinned)
    writeFileSync(join(dir, 'lib', 'util.py'), 'x = 2')
    const edited = await sourceFingerprint(dir)
    expect(edited).not.toBe(pinned)
    writeFileSync(join(dir, 'source.json'), JSON.stringify({ command: 'python3 other.py' }))
    expect(await sourceFingerprint(dir)).not.toBe(edited)
  })

  it('没同意过或内容变了就不跑，不到间隔也停；同意现在这份后继续', async () => {
    const dir = source('echo \'{"id":"1","text":"a"}\'')
    let approved: string | null = null
    const feed = subSourceFeed(dir, 'inbox-builds', 'Builds', { warn: vi.fn(), approved: async () => approved })
    const poll = (cursor: { ranAt: number } | null) => feed.poll(cursor, new AbortController().signal, {})
    await expect(poll(null)).rejects.toBeInstanceOf(CommandNotApproved)
    approved = await sourceFingerprint(dir)
    const first = await poll(null)
    expect(first.events.map(event => event.id)).toEqual(['1'])
    writeFileSync(join(dir, 'source.json'), JSON.stringify({ command: 'echo \'{"id":"2","text":"b"}\'' }))
    await expect(poll(first.cursor)).rejects.toBeInstanceOf(CommandNotApproved)
    approved = await sourceFingerprint(dir)
    expect((await poll(null)).events.map(event => event.id)).toEqual(['2'])
  })

  it('改过的来源立刻标为待确认，游标不动；确认后提示消失', async () => {
    const store = memoryStore()
    const id = 'inbox-builds'
    await patchState(store, current => ({ settings: { ...current.settings, feeds: { [id]: true } }, cursors: { [id]: { ranAt: 1 } } }))
    let blocked = true
    const ctx = { logger: { warn: vi.fn(), info: vi.fn() } } as unknown as Context
    const feeds = new Feeds(ctx, Promise.resolve(store), () => {}, () => {})
    feeds.add({ id, name: 'Builds', threadIsTask: false, poll: async () => { if (blocked) throw new CommandNotApproved(); return { events: [], cursor: { ranAt: 2 } } } }, true)
    await feeds.poll(id)
    const view = () => feeds.list(store).find(feed => feed.id === id)
    expect(view()).toMatchObject({ enabled: true, error: 'changed' })
    expect(state(store).cursors[id]).toEqual({ ranAt: 1 })
    blocked = false
    await feeds.poll(id)
    expect(view()).toMatchObject({ error: null })
    feeds.dispose()
  })
})
