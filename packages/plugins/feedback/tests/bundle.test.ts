/**
 * 日志包（用例翻译自旧版 Rust 的 desktop_bundle_tests.rs）：校验规则、选哪几天的日志、包内清单与 feedback.md 的全文、
 * tar 头的属主权限与时间、可选来源缺失时的说明。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildFeedbackBundle, feedbackProblem, osDescription, recentLogFiles } from '../src/bundle.ts'
import { untar } from './helpers.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ftai-feedback-'))
  dirs.push(dir)
  return dir
}

function write(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

/** 本地时间 2026-08-19 12:00。 */
const NOW = new Date(2026, 7, 19, 12, 0, 0)

describe('校验', () => {
  it('正文去空白后为空、超过 32 KiB，或元数据超过 1 KiB 时给出对应问题；空串元数据合格', () => {
    expect(feedbackProblem('   ', [])).toBe('details-required')
    expect(feedbackProblem('a'.repeat(33 * 1024), [])).toBe('details-too-long')
    // 按 UTF-8 字节计：一个汉字三字节
    expect(feedbackProblem('问'.repeat(11 * 1024), [])).toBe('details-too-long')
    expect(feedbackProblem('bug', [null, 'x'.repeat(1025)])).toBe('metadata-too-long')
    expect(feedbackProblem('bug', ['', null])).toBeUndefined()
  })
})

describe('选日志', () => {
  it('只要当天及前两天（本地日期）的按天日志，普通文件、按名排序；不再带 frontend.log；目录不在时为空', async () => {
    const dir = tempDir()
    for (const name of ['2026-08-19.log', '2026-08-18.log', '2026-08-17.log', '2026-08-16.log', 'frontend.log', 'random.txt']) {
      write(join(dir, name), name)
    }
    mkdirSync(join(dir, '2026-08-18.log.d'))
    // 跨月：8 月 1 日往前两天是 7 月 30、31 日
    for (const name of ['2026-07-31.log', '2026-07-30.log', '2026-07-29.log']) write(join(dir, name), name)

    expect((await recentLogFiles(dir, NOW)).map((path) => basename(path))).toEqual(['2026-08-17.log', '2026-08-18.log', '2026-08-19.log'])
    expect((await recentLogFiles(dir, new Date(2026, 7, 1))).map((path) => basename(path))).toEqual(['2026-07-30.log', '2026-07-31.log'])
    expect(await recentLogFiles(join(dir, 'missing'), NOW)).toEqual([])
  })
})

describe('打包', () => {
  it('包含 feedback.md、近几天的日志、审批记录与会话历史；feedback.md 逐字同格式，元数据里的换行变成空格', async () => {
    const home = tempDir()
    const logDir = join(home, 'logs')
    write(join(logDir, '2026-08-19.log'), 'system-log-entry\n')
    write(join(logDir, '2026-08-01.log'), 'too old')
    const auditFile = join(home, 'audit', 'guardian-approvals.jsonl')
    write(auditFile, '{"decision":"allow","rule":"git_write"}\n')

    const bytes = await buildFeedbackBundle(
      { details: 'Expected X\nbut got Y', appVersion: '0.11.13', userId: 'user-42', sessionId: 'session\nxyz' },
      { logDir, auditFile, session: '{"type":"session","id":"s1"}\n' },
      NOW,
    )

    // 服务端只认 gzip 魔数开头的附件
    expect([...bytes.subarray(0, 2)]).toEqual([0x1f, 0x8b])
    const files = untar(bytes)
    expect([...files.keys()]).toEqual(['feedback.md', 'logs/2026-08-19.log', 'audit/guardian-approvals.jsonl', 'session/current-session.jsonl'])
    expect(files.get('logs/2026-08-19.log')?.text).toBe('system-log-entry\n')
    expect(files.get('audit/guardian-approvals.jsonl')?.text).toContain('git_write')
    expect(files.get('session/current-session.jsonl')?.text).toContain('"id":"s1"')
    expect(files.get('feedback.md')?.text).toBe([
      '# FtAi Feedback',
      '',
      `- Created at: ${NOW.toISOString()}`,
      `- Operating system: ${osDescription()}`,
      '- App version: 0.11.13',
      '- User ID: user-42',
      '- Session ID: session xyz',
      '- System log files: 1 (current date and previous two dates)',
      '- Guardian approval audit: included (redacted)',
      '- Current session history: included',
      '',
      '## Details',
      '',
      'Expected X\nbut got Y',
      '',
    ].join('\n'))

    const header = files.get('feedback.md')
    expect(header).toMatchObject({ mode: 0o600, uname: 'ftai', gname: 'ftai', mtime: Math.floor(NOW.getTime() / 1000) })
  })

  it('没有日志目录、审批记录与会话历史时只有 feedback.md，并写明不可用', async () => {
    const home = tempDir()
    const bytes = await buildFeedbackBundle(
      { details: 'issue', appVersion: '0.11.13', userId: null, sessionId: null },
      { logDir: undefined, auditFile: join(home, 'audit', 'guardian-approvals.jsonl'), session: undefined },
      NOW,
    )
    const files = untar(bytes)
    expect([...files.keys()]).toEqual(['feedback.md'])
    const markdown = files.get('feedback.md')?.text ?? ''
    expect(markdown).toContain('- User ID: not available\n')
    expect(markdown).toContain('- Session ID: not available\n')
    expect(markdown).toContain('- System log files: 0 (current date and previous two dates)\n')
    expect(markdown).toContain('- Guardian approval audit: not available\n')
    expect(markdown).toContain('- Current session history: not included\n')
  })

  it('正文超过一个 tar 块时按块补齐，后面的条目照常读出', async () => {
    const home = tempDir()
    const logDir = join(home, 'logs')
    write(join(logDir, '2026-08-18.log'), 'a'.repeat(1300))
    write(join(logDir, '2026-08-19.log'), 'b')
    const files = untar(await buildFeedbackBundle(
      { details: 'issue', appVersion: '1', userId: null, sessionId: null },
      { logDir, auditFile: join(home, 'none'), session: undefined },
      NOW,
    ))
    expect(files.get('logs/2026-08-18.log')?.text).toBe('a'.repeat(1300))
    expect(files.get('logs/2026-08-19.log')?.text).toBe('b')
  })
})
