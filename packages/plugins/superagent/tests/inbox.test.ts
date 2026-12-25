import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { excerpt } from '../src/excerpt.ts'
import { cleanToken, SourceTokens, sourceTokenRef } from '../src/source-tokens.ts'
import { inboxEvent, isWritableFile, readSourceConfig, runFetch, sourceFingerprint, subFolders, subSourceFeed } from '../src/sources/inbox.ts'

describe('收件箱', () => {
  it('必填 id 与 text，可选字段不合规时当没给，过长的正文留一头一尾', () => {
    expect(inboxEvent({ id: ' 1 ', text: 'hi', thread: 't', author: 'a', url: 'ftp://x', at: '2026-11-24T00:00:00Z', priority: 'urgent' }))
      .toEqual({ id: '1', text: 'hi', thread: 't', author: 'a', at: Date.parse('2026-11-24T00:00:00Z') })
    expect(inboxEvent({ id: '2', text: `开头${'x'.repeat(2500)}请周五前回复`, url: 'https://x/y', at: 5, priority: 'low' })).toMatchObject({ text: expect.stringMatching(/^开头x+\n\[… 508 …\]\nx+请周五前回复$/), url: 'https://x/y', at: 5, priority: 'low' })
    for (const bad of [null, [], { id: '1' }, { text: 'hi' }, { id: 1, text: 'hi' }, { id: '1', text: '  ' }]) expect(inboxEvent(bad)).toBeNull()
  })
})

it('摘过的正文再摘一次不变，刚过上限的不摘', () => {
  const once = excerpt('字'.repeat(5_000_000))
  expect(excerpt(once)).toBe(once)
  expect(excerpt('字'.repeat(2001))).toBe('字'.repeat(2001))
})

describe('收件箱里本人写的消息', () => {
  it('own 为 true 才算本人，记为低优先级', () => {
    expect(inboxEvent({ id: 'a', text: '我回了', own: true })).toMatchObject({ kind: 'own', priority: 'low' })
    expect(inboxEvent({ id: 'a', text: '我回了', own: 'yes' })).not.toHaveProperty('kind')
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

  it('命令按间隔跑，输出一行一条；文件照常读', async () => {
    const dir = folder({ name: '构建', command: 'echo \'{"id":"1","text":"build failed"}\'; echo bad', intervalMinutes: 5 })
    writeFileSync(join(dir, 'a.jsonl'), '{"id":"2","text":"from file"}\n')
    let now = Date.now() + 10_000
    const warn = vi.fn()
    const feed = subSourceFeed(dir, 'inbox-builds', '构建', { warn, approved: () => sourceFingerprint(dir), now: () => now })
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
    const feed = subSourceFeed(dir, 'inbox-x', 'x', { warn: vi.fn(), approved: () => sourceFingerprint(dir) })
    await expect(feed.poll({ ranAt: 0 }, signal, {})).rejects.toThrow()
  })

  it('工具写的文件不能跳出文件夹、写隐藏文件或不算进指纹的内容，换大小写也不行', () => {
    for (const ok of ['fetch.py', 'lib/util.py', 'lib/state/seen.json', 'State.py']) expect(isWritableFile(ok), ok).toBe(true)
    for (const bad of ['../x', 'a/../b', '.env', 'a/.hidden', '/abs', 'a//b', '']) expect(isWritableFile(bad), bad).toBe(false)
    for (const bad of ['source.json', 'a.jsonl', 'lib/a.jsonl.tmp', 'done/a.txt', 'state/seen.json', '__pycache__/a.pyc', 'lib/__pycache__/a.pyc']) {
      expect(isWritableFile(bad), bad).toBe(false)
      expect(isWritableFile(bad.toUpperCase()), bad.toUpperCase()).toBe(false)
    }
  })
})

describe('来源的令牌', () => {
  const store = () => {
    const values = new Map<string, string>()
    return { values, credentials: { resolve: async (ref: string) => values.has(ref) ? { value: values.get(ref)! } as never : undefined, set: async (ref: string, value: string) => { values.set(ref, value) }, unset: async (ref: string) => { values.delete(ref) } } }
  }
  const request = { sessionId: 's', name: 'Mail', label: 'API key', url: null, rejected: false }
  const live = () => new AbortController().signal

  it('只收一行合规的；`a-b` 与 `a_b` 各存各的', () => {
    expect([cleanToken(' abc '), cleanToken(''), cleanToken('a\nb'), cleanToken('x'.repeat(5000)), cleanToken(3)]).toEqual(['abc', null, null, null, null])
    expect(new Set(['inbox-a-b', 'inbox-a_b', 'inbox-ab', 'inbox-a-_b', 'inbox-a_-b'].map(sourceTokenRef)).size).toBe(5)
  })

  it('填好存下，关掉不存；不合规的留着再填；取消时抛错；移除来源时令牌一起删', async () => {
    const { values, credentials } = store()
    const tokens = new SourceTokens(credentials, () => {})
    const saved = tokens.ask('inbox-mail', request, live())
    const [asked] = tokens.requests()
    expect(asked).toMatchObject(request)
    expect(await tokens.answer(asked!.id, 'a\nb')).toBe(false)
    expect(tokens.requests()).toHaveLength(1)
    expect(await tokens.answer(asked!.id, ' secret ')).toBe(true)
    expect([await saved, await tokens.get('inbox-mail'), tokens.requests()]).toEqual([true, 'secret', []])
    const closed = tokens.ask('inbox-mail', request, live())
    await tokens.answer(tokens.requests()[0]!.id, null)
    expect([await closed, await tokens.get('inbox-mail')]).toEqual([false, 'secret'])
    const abort = new AbortController()
    const cancelled = tokens.ask('inbox-mail', request, abort.signal)
    abort.abort()
    await expect(cancelled).rejects.toThrow()
    const removed = tokens.ask('inbox-mail', request, live())
    await tokens.forget('inbox-mail')
    expect([await removed, values.size, tokens.requests()]).toEqual([false, 0, []])
  })

  it('命令经环境变量拿到令牌与试读标记；输出与报错里的令牌遮掉', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'superagent-token-'))
    writeFileSync(join(dir, 'fetch.cjs'), 'const { SOURCE_TOKEN: token, SOURCE_TRIAL: trial } = process.env\nif (process.argv[2]) { console.error(token); process.exit(1) }\nconsole.log(JSON.stringify({ id: "1", text: `${token?.length} ${trial} ${token}` }))\nconsole.log("bad")\n')
    const command = `"${process.execPath}" fetch.cjs`
    expect(await runFetch(dir, command, 'secret', { trial: true })).toEqual({ events: [{ id: '1', text: '6 1 ***' }], bad: [2] })
    expect((await runFetch(dir, command, null)).events[0]!.text).toBe('undefined undefined undefined')
    const failure = await runFetch(dir, `${command} fail`, 'secret').catch((error: Error) => error.message)
    expect(failure).toContain('***')
    expect(failure).not.toContain('secret')
  })
})
