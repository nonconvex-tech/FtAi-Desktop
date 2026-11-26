/**
 * 反馈日志包（翻译自旧版 Rust 的 feedback/src/desktop_bundle.rs）：只在内存里打一个 `.tar.gz`，由界面随反馈上传。
 * 包内清单与命名是服务端排查流程依赖的格式：`feedback.md`、`logs/<近 3 天的应用日志>`、
 * `audit/guardian-approvals.jsonl`，以及可选的 `session/current-session.jsonl`。日志与会话历史原样打包，同旧版。
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { release, type } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { tarEntries, type TarEntry } from './tar.ts'

const MAX_DETAILS_BYTES = 32 * 1024
const MAX_METADATA_BYTES = 1024
/** 当天及前两天（本地日期）的按天滚动日志。 */
const LOG_DAYS = 3

export type FeedbackProblem = 'details-required' | 'details-too-long' | 'metadata-too-long'

/**
 * 校验正文与元数据长度：正文去首尾空白后判空、按 UTF-8 字节计长；元数据各自去空白后计长。
 * @returns 第一个问题；合格时为 undefined。
 */
export function feedbackProblem(details: string, metadata: readonly (string | null)[]): FeedbackProblem | undefined {
  const trimmed = details.trim()
  if (trimmed.length === 0) return 'details-required'
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_DETAILS_BYTES) return 'details-too-long'
  if (metadata.some((value) => value !== null && Buffer.byteLength(value.trim(), 'utf8') > MAX_METADATA_BYTES)) return 'metadata-too-long'
  return undefined
}

/** 去首尾空白后为空的值视同没有。 */
export function presentOrNull(value: string | null): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 ? trimmed : null
}

function dailyLogName(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.log`
}

/**
 * 日志目录里当天及前两天（本地日期）的 `YYYY-MM-DD.log`，只要普通文件，按文件名排序。目录不在时为空。
 * 旧版还带一个历史遗留的 `frontend.log`，现在已经没有进程写它，不再找。
 */
export async function recentLogFiles(logDir: string, today: Date): Promise<string[]> {
  const wanted = new Set(Array.from({ length: LOG_DAYS }, (_, back) =>
    dailyLogName(new Date(today.getFullYear(), today.getMonth(), today.getDate() - back))))
  let names: string[]
  try {
    names = await readdir(logDir)
  } catch {
    return []
  }
  const files: string[] = []
  for (const name of names.filter((candidate) => wanted.has(candidate)).sort()) {
    const path = join(logDir, name)
    if ((await stat(path).catch(() => undefined))?.isFile() === true) files.push(path)
  }
  return files
}

export interface FeedbackInfo {
  /** 已去首尾空白的正文。 */
  details: string
  appVersion: string
  userId: string | null
  sessionId: string | null
}

export interface BundleSources {
  /** 应用日志目录；没有时不带日志。 */
  logDir: string | undefined
  /** Guardian 审批记录（写入时已脱敏）。 */
  auditFile: string
  /** 用户勾选附带时，已读出的会话日志正文。 */
  session: string | undefined
}

/** 元数据各占一行，换行换成空格，免得伪造出额外的字段行。 */
function singleLine(value: string): string {
  return value.replace(/[\r\n]/g, ' ').trim()
}

/** 同旧版的 `${os.type()} ${os.release()}`：如 `Darwin 25.0.0`、`Windows_NT 10.0.22631`。 */
export function osDescription(): string {
  return `${type()} ${release()}`
}

export function feedbackMarkdown(info: FeedbackInfo, facts: { createdAt: string; os: string; logCount: number; hasAudit: boolean; hasSession: boolean }): string {
  const optional = (value: string | null) => value === null ? 'not available' : singleLine(value)
  return [
    '# FtAi Feedback',
    '',
    `- Created at: ${singleLine(facts.createdAt)}`,
    `- Operating system: ${singleLine(facts.os)}`,
    `- App version: ${singleLine(info.appVersion)}`,
    `- User ID: ${optional(info.userId)}`,
    `- Session ID: ${optional(info.sessionId)}`,
    `- System log files: ${String(facts.logCount)} (current date and previous two dates)`,
    `- Guardian approval audit: ${facts.hasAudit ? 'included (redacted)' : 'not available'}`,
    `- Current session history: ${facts.hasSession ? 'included' : 'not included'}`,
    '',
    '## Details',
    '',
    info.details,
    '',
  ].join('\n')
}

/**
 * 生成日志包。单个日志或审批记录读不出来只跳过它（feedback.md 的计数仍按筛出的文件数，同旧版）；
 * 会话历史由调用方读好交进来。
 * @param now - 决定选哪几天的日志、feedback.md 的时间与包内文件的修改时间。
 */
export async function buildFeedbackBundle(info: FeedbackInfo, sources: BundleSources, now: Date): Promise<Buffer> {
  const logs = sources.logDir === undefined ? [] : await recentLogFiles(sources.logDir, now)
  const hasAudit = (await stat(sources.auditFile).catch(() => undefined))?.isFile() === true
  const markdown = feedbackMarkdown(info, {
    createdAt: now.toISOString(),
    os: osDescription(),
    logCount: logs.length,
    hasAudit,
    hasSession: sources.session !== undefined,
  })
  const entries: TarEntry[] = [{ name: 'feedback.md', data: Buffer.from(markdown, 'utf8') }]
  for (const path of logs) {
    const data = await readFile(path).catch(() => undefined)
    if (data !== undefined) entries.push({ name: `logs/${basename(path)}`, data })
  }
  if (hasAudit) {
    const data = await readFile(sources.auditFile).catch(() => undefined)
    if (data !== undefined) entries.push({ name: 'audit/guardian-approvals.jsonl', data })
  }
  if (sources.session !== undefined) entries.push({ name: 'session/current-session.jsonl', data: Buffer.from(sources.session, 'utf8') })
  // 几天的日志可能有几 MB，压缩放到线程池里，不卡宿主的事件循环
  return await promisify(gzip)(tarEntries(entries, Math.floor(now.getTime() / 1000)))
}
