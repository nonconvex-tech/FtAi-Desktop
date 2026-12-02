/**
 * 日志包（用例翻译自旧版 Rust 的 desktop_bundle_tests.rs）：校验规则、选哪几天的日志、超过一个 tar 块的正文。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildFeedbackBundle, feedbackProblem, recentLogFiles } from '../src/bundle.ts'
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
