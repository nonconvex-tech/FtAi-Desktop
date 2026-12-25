/**
 * 通用收件箱：用户或脚本往插件数据目录下的 `inbox/` 放 `*.jsonl`，一行一条消息，不用写插件。
 *
 * - 根目录是内置来源 `inbox`（旧版的放法，设置页只在它开着时列出）；每个子文件夹是一个独立来源 `inbox-<文件夹名>`
 *   （{@link subSourceFeed}），名字与开关各自独立。子文件夹里的 `source.json` 给名字，可选给一条取消息的命令与间隔。
 *
 * - 一行一个 JSON 对象：必填 `id`、`text`，可选 `thread`、`author`、`title`、`url`（只认 http(s)）、`at`（毫秒或 ISO 时间）、
 *   `priority`（`high` / `low`，默认 `high`）、`own`（`true` 是用户本人写的，`kind` 记为 `own`）。不给 `thread` 时每条自成一串；同一串的后续消息照常交给评估，不按规则直接转给工单。
 * - 读完的文件移进 `done/`（文件名前加移入的时间），保留 7 天。按 `id` 去重：同一个文件再放一次不会重复处理。
 * - 正文超过 2000 字留开头和结尾（{@link excerpt}），其余文字字段 200 字；超过 1 MB 的文件不读（留在原处，只记一次日志）；坏行跳过，只在日志里记文件与行号。
 * - 2 秒内改过的文件这一轮不读，免得读到写了一半的文件；目录有变化时等 2.5 秒再读一轮（`watchInbox`），另有每分钟一轮兜底。
 */
import { createHash } from 'node:crypto'
import { exec } from 'node:child_process'
import { watch } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { FeedEvent, MessageFeed } from '@ftai/plugin-sdk/host'
import { INBOX_PREFIX } from '../feed-on.ts'
import { excerpt } from '../excerpt.ts'

/** 子来源的 id 前缀：注册的来源不能用（定义在 `feed-on.ts`）。 */
export { INBOX_PREFIX }

export const INBOX_MAX_BYTES = 1024 * 1024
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
    text: excerpt(line.text),
    ...field('thread'), ...field('author'), ...field('title'),
    ...typeof line.url === 'string' && /^https?:\/\//i.test(line.url) && line.url.length <= URL_MAX ? { url: line.url } : {},
    ...Number.isFinite(at) ? { at } : {},
    ...line.priority === 'low' || line.own === true ? { priority: 'low' as const } : {},
    ...line.own === true ? { kind: 'own' } : {},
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
    name: { 'zh-CN': '收件箱', 'en-US': 'Inbox' },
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
          // 没写时间的按文件放进来的时间（移动也会更新 ctime）：来源关着、应用关着时放进来的才认得出
          if (event) events.push({ at: info.ctimeMs, ...event })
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

/** 子文件夹名：同来源 id 的写法，加上前缀不超过 64 字。不合规的文件夹不当来源。 */
export const SUB_FOLDER = /^[a-z0-9][a-z0-9_-]{0,57}$/
export const SOURCE_FILE = 'source.json'
/** 工具往子文件夹里写的文件路径：可带子目录，每段不以 `.` 开头（挡掉 `..` 与隐藏文件）。 */
const INBOX_FILE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}(\/[A-Za-z0-9_][A-Za-z0-9._-]{0,63}){0,3}$/
/** 取消息命令的产品约束：一次最多跑多久、输出最多多大，间隔的取值范围（分钟，不给时 5）。 */
export const SCRIPT_TIMEOUT_MS = 60_000
export const SCRIPT_MAX_BYTES = INBOX_MAX_BYTES
const INTERVAL_DEFAULT = 5
const INTERVAL_MAX = 24 * 60
const NAME_MAX = 64
export const COMMAND_MAX = 2000
/** 来源说明最长多少字（产品约束）：给用户看的一两句，写长了截断。 */
const DESCRIPTION_MAX = 120

/** 子来源的配置（`source.json`）。 */
export interface SubSourceConfig {
  name: string
  /** 给用户看的说明：读哪里、读什么；没写时为 null。 */
  description: string | null
  /** 取消息的命令；只靠外部程序往文件夹里写时为 null。 */
  command: string | null
  intervalMinutes: number
}

/** 说明收成一段，最长 {@link DESCRIPTION_MAX} 字。 */
export const clipDescription = (text: string): string => {
  const line = text.trim().replace(/\s+/g, ' ')
  return line.length > DESCRIPTION_MAX ? `${line.slice(0, DESCRIPTION_MAX - 1)}…` : line
}

/** 读子文件夹的 `source.json`；没有或写错时名字用文件夹名、没有命令，不合规的字段当没给。 */
export async function readSourceConfig(folder: string, fallbackName: string): Promise<SubSourceConfig> {
  let value: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(await readFile(join(folder, SOURCE_FILE), 'utf8')) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) value = parsed as Record<string, unknown>
  } catch { /* 没有或写错 */ }
  const name = typeof value.name === 'string' && value.name.trim() ? value.name.trim().slice(0, NAME_MAX) : fallbackName
  const description = typeof value.description === 'string' && value.description.trim() ? clipDescription(value.description) : null
  const command = typeof value.command === 'string' && value.command.trim() && value.command.length <= COMMAND_MAX ? value.command.trim() : null
  const minutes = typeof value.intervalMinutes === 'number' && Number.isInteger(value.intervalMinutes) ? value.intervalMinutes : INTERVAL_DEFAULT
  return { name, description, command, intervalMinutes: Math.min(Math.max(minutes, 1), INTERVAL_MAX) }
}

/** 收件箱下当作来源的子文件夹（不含 `done/`），按名字排。目录不在时为空，别的读取错误照样抛出（调用方据此不清理开关）。 */
export async function subFolders(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return entries.filter(entry => entry.isDirectory() && entry.name !== 'done' && SUB_FOLDER.test(entry.name)).map(entry => entry.name).sort()
}

/** 脚本自己的状态放这里：不算进 {@link sourceFingerprint}，每次运行改了它也不用重新确认。 */
export const STATE_FOLDER = 'state'
/** 文件夹顶层不算进指纹的：配置（命令单独算）、读完的消息、脚本状态。 */
const UNPINNED = new Set([SOURCE_FILE, 'done', STATE_FOLDER])

/**
 * 工具能不能往子文件夹里写这个文件：路径合规，且不是配置（由工具自己生成）或不算进 {@link sourceFingerprint} 的内容。
 * 安全边界：能写进不算指纹的地方（如 `__pycache__`），就能绕过用户确认换掉要跑的内容。
 * 按小写比较：macOS 与 Windows 默认不分大小写，写 `__PYCACHE__/` 会落进已有的 `__pycache__/`。
 */
export function isWritableFile(name: string): boolean {
  const path = name.toLowerCase(), parts = path.split('/')
  return INBOX_FILE.test(name) && !UNPINNED.has(parts[0]!) && !path.includes('.jsonl') && !parts.includes('__pycache__')
}

/**
 * 子来源要用户确认的内容的指纹：`source.json` 里的命令，加上文件夹里其余文件（递归）的内容。没有命令时为空串。
 *
 * 只比命令文本挡不住改脚本：命令常是 `python3 fetch.py`，改 `fetch.py` 命令不变。所以脚本与它读的文件一起算进来，
 * 只排除消息文件（文件名含 `.jsonl`，含写到一半的临时名）、隐藏文件、{@link UNPINNED} 与 Python 运行时自动写的 `__pycache__`
 * （ponytail: 篡改 `.pyc` 挡不住；要挡就让命令带 `-B` 并把 `__pycache__` 也算进来）。
 * 命令引用文件夹外的文件时那些文件不在指纹里，Skill 要求脚本放进文件夹。
 */
export async function sourceFingerprint(folder: string): Promise<string> {
  const { command } = await readSourceConfig(folder, '')
  if (!command) return ''
  const hash = createHash('sha256').update(command)
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
      if (entry.name.startsWith('.') || entry.name.includes('.jsonl') || (!prefix && UNPINNED.has(entry.name)) || entry.name === '__pycache__') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path, `${prefix}${entry.name}/`)
      else if (entry.isFile()) hash.update(`\0${prefix}${entry.name}\0`).update(createHash('sha256').update(await readFile(path)).digest('hex'))
    }
  }
  await walk(folder, '')
  return hash.digest('hex')
}

/** 命令或脚本改过、还没被用户重新确认：不运行，对话里弹卡片或在来源弹窗里确认后继续。 */
export class CommandNotApproved extends Error {
  constructor() {
    super('the command or its script changed since the user last agreed to run it')
    this.name = 'CommandNotApproved'
  }
}

const run = promisify(exec)

/** 给脚本的环境变量：用户填的令牌，与试读的标记（有它时脚本不能记「读到哪了」）。写进 Skill 的约定。 */
export const TOKEN_ENV = 'SOURCE_TOKEN'
export const TRIAL_ENV = 'SOURCE_TRIAL'

/**
 * 跑一次取消息的命令，输出一行一条；坏行不算，行号列在 `bad`。失败（超时、输出过大、退出码非零）时抛错。
 * 安全边界：输出与报错会给模型看、进日志，里面出现的令牌原文先遮掉；脚本有意变形后再输出的挡不住。
 */
export async function runFetch(folder: string, command: string, token: string | null, { signal, trial = false }: { signal?: AbortSignal | undefined; trial?: boolean } = {}): Promise<{ events: FeedEvent[]; bad: number[] }> {
  const hide = (text: string) => token ? text.replaceAll(token, '***') : text
  // 两个变量都按这一次的来，不沿用应用自己环境里的同名变量
  const env = { ...process.env, [TOKEN_ENV]: token ?? undefined, [TRIAL_ENV]: trial ? '1' : undefined }
  const { stdout } = await run(command, { cwd: folder, timeout: SCRIPT_TIMEOUT_MS, maxBuffer: SCRIPT_MAX_BYTES, ...signal ? { signal } : {}, windowsHide: true, encoding: 'utf8', env })
    .catch((error: unknown) => { throw new Error(hide(error instanceof Error ? error.message : String(error))) })
  const events: FeedEvent[] = [], bad: number[] = []
  hide(stdout).split(/\r?\n/).forEach((raw, index) => {
    if (!raw.trim()) return
    let event: FeedEvent | null = null
    try { event = inboxEvent(JSON.parse(raw)) } catch { /* 坏行 */ }
    if (event) events.push(event)
    else bad.push(index + 1)
  })
  return { events, bad }
}

/**
 * 子来源：先按间隔跑取消息的命令（有的话），再读文件夹里的 `*.jsonl`，两路的消息格式相同。
 *
 * - 游标是命令上次成功跑完的时间；没到间隔不跑。命令失败时抛错，游标不动，文件也留到下一轮再读（来源坏了时整条不读，设置页提示出错）。
 * - 安全边界：命令与文件夹里的脚本只在与用户上次同意时一致时才跑（`approved` 记的是 {@link sourceFingerprint}），改过就整条停下，
 *   等用户本人确认。不到间隔也先比对，改完马上能提示。
 * - 命令在子文件夹里经系统 shell 跑，不读用户的 shell 配置；标准输出一行一条，超时、输出过大、退出码非零都算失败。
 */
export function subSourceFeed(folder: string, id: string, name: string, deps: {
  warn(line: string): void
  /** 用户上次同意运行的指纹（{@link sourceFingerprint}）；没同意过时为 null。 */
  approved(): Promise<string | null>
  /** 用户给这个来源填的令牌；没填过时为 null。 */
  token?: () => Promise<string | null>
  now?: () => number
}): MessageFeed<{ ranAt: number } | null> {
  const now = deps.now ?? Date.now
  const files = inboxFeed(folder, deps.warn, now)
  return {
    id,
    name,
    threadIsTask: false,
    async poll(cursor, signal) {
      const config = await readSourceConfig(folder, name)
      const events: FeedEvent[] = []
      let next = cursor
      if (config.command && await deps.approved() !== await sourceFingerprint(folder)) throw new CommandNotApproved()
      if (config.command && (!cursor || now() - cursor.ranAt >= config.intervalMinutes * 60_000)) {
        const read = await runFetch(folder, config.command, await deps.token?.() ?? null, { signal })
        events.push(...read.events)
        for (const line of read.bad) deps.warn(`superagent: ${id} command output line ${line} is not a valid message, skipped`)
        next = { ranAt: now() }
      }
      const read = await files.poll(null, signal, {})
      return { events: [...events, ...read.events], cursor: next }
    },
  }
}

/** 收件箱有变化时（等文件写完）通知，含子文件夹里的。返回停止监听；监听挂不上时只靠每分钟一轮。 */
export async function watchInbox(dir: string, changed: () => void): Promise<() => void> {
  await mkdir(dir, { recursive: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // 递归监听：子来源的文件、新建与删掉的子文件夹都要当场跟上（Node 20 起各平台都支持）
    const watcher = watch(dir, { recursive: true }, () => {
      clearTimeout(timer)
      timer = setTimeout(changed, SETTLE_MS + 500)
    })
    watcher.on('error', () => watcher.close())
    return () => { clearTimeout(timer); watcher.close() }
  } catch {
    return () => {}
  }
}
