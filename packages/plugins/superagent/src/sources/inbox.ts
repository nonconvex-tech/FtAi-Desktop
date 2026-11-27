/**
 * 通用收件箱（内置来源 `inbox`）：用户或脚本往插件数据目录下的 `inbox/` 放 `*.jsonl`，一行一条消息，不用写插件。
 *
 * - 一行一个 JSON 对象：必填 `id`、`text`，可选 `thread`、`author`、`title`、`url`（只认 http(s)）、`at`（毫秒或 ISO 时间）、
 *   `priority`（`high` / `low`，默认 `high`）。不给 `thread` 时每条自成一串；同一串的后续消息照常交给评估，不按规则直接转给工单。
 * - 读完的文件移进 `done/`（文件名前加移入的时间），保留 7 天。按 `id` 去重：同一个文件再放一次不会重复处理。
 * - 正文超过 2000 字截断，其余文字字段 200 字；超过 1 MB 的文件不读（留在原处，只记一次日志）；坏行跳过，只在日志里记文件与行号。
 * - 2 秒内改过的文件这一轮不读，免得读到写了一半的文件；目录有变化时等 2.5 秒再读一轮（`watchInbox`），另有每分钟一轮兜底。
 */
import { watch } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { FeedEvent, MessageFeed } from '@ftai/plugin-sdk/host'

export const INBOX_MAX_BYTES = 1024 * 1024
const TEXT_MAX = 2000
const FIELD_MAX = 200
const URL_MAX = 2000
/** 改过之后多久才读：写文件的一方一般在这之内写完。 */
const SETTLE_MS = 2000
const DONE_KEEP_MS = 7 * 86_400_000

const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text

/** 一行归成事件；不是对象、缺 `id` 或 `text` 时为 null。可选字段不合规时当没给。 */
export function inboxEvent(value: unknown): FeedEvent | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const line = value as Record<string, unknown>
  const id = typeof line.id === 'string' ? line.id.trim() : ''
  if (!id || id.length > FIELD_MAX || typeof line.text !== 'string' || !line.text.trim()) return null
  const field = (key: string) => typeof line[key] === 'string' && line[key].trim() ? { [key]: clip(line[key].trim(), FIELD_MAX) } : {}
  const at = typeof line.at === 'number' ? line.at : typeof line.at === 'string' ? Date.parse(line.at) : Number.NaN
  return {
    id,
    text: clip(line.text, TEXT_MAX),
    ...field('thread'), ...field('author'), ...field('title'),
    ...typeof line.url === 'string' && /^https?:\/\//i.test(line.url) && line.url.length <= URL_MAX ? { url: line.url } : {},
    ...Number.isFinite(at) ? { at } : {},
    ...line.priority === 'low' ? { priority: 'low' as const } : {},
  }
}

/**
 * 收件箱来源。没有游标：读完的文件移走，靠 id 去重。
 * @param warn - 写日志（坏行、过大的文件）；不带消息内容。
 */
export function inboxFeed(dir: string, warn: (line: string) => void, now: () => number = Date.now): MessageFeed<null> {
  // 过大的文件每个只记一次，免得每分钟一条日志
  const oversized = new Set<string>()
  return {
    id: 'inbox',
    name: 'Inbox',
    threadIsTask: false,
    async poll() {
      const done = join(dir, 'done')
      await mkdir(done, { recursive: true })
      const events: FeedEvent[] = []
      for (const name of (await readdir(dir)).filter(item => item.endsWith('.jsonl')).sort()) {
        const path = join(dir, name)
        const info = await stat(path).catch(() => null)
        if (!info?.isFile() || now() - info.mtimeMs < SETTLE_MS) continue
        if (info.size > INBOX_MAX_BYTES) {
          if (!oversized.has(name)) warn(`superagent: inbox ${name} is larger than 1 MB, skipped`)
          oversized.add(name)
          continue
        }
        const text = await readFile(path, 'utf8')
        text.split(/\r?\n/).forEach((raw, index) => {
          if (!raw.trim()) return
          let event: FeedEvent | null = null
          try { event = inboxEvent(JSON.parse(raw)) } catch { /* 坏行 */ }
          if (event) events.push(event)
          else warn(`superagent: inbox ${name}:${index + 1} is not a valid message, skipped`)
        })
        // 移入时间写进文件名：rename 不改修改时间，按它清理会把刚移入的旧文件当成过期的
        await rename(path, join(done, `${now()}-${name}`))
      }
      for (const name of await readdir(done)) {
        const movedAt = Number(/^(\d+)-/.exec(name)?.[1])
        if (movedAt && now() - movedAt > DONE_KEEP_MS) await unlink(join(done, name)).catch(() => {})
      }
      return { events, cursor: null }
    },
  }
}

/** 目录有变化时（等文件写完）读一轮。返回停止监听；监听挂不上时只靠每分钟一轮。 */
export async function watchInbox(dir: string, changed: () => void): Promise<() => void> {
  await mkdir(dir, { recursive: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const watcher = watch(dir, () => {
      clearTimeout(timer)
      timer = setTimeout(changed, SETTLE_MS + 500)
    })
    watcher.on('error', () => watcher.close())
    return () => { clearTimeout(timer); watcher.close() }
  } catch {
    return () => {}
  }
}
