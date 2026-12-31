/**
 * 主动助理自己的记忆：每个账户一份 `user.md`，就是界面上的「指令」，一份自然语言文本，不分类别，整份交给模型。
 * 用户的通用偏好在应用的账户记忆里，直接去读，不抄进来。另有只追加的 `changes.jsonl`，记每次修改的前后内容与来自哪段对话，用来撤销和查来历，不交给模型。
 *
 * - 按账户分目录（`memory/<槽>/`），换账户就换一份；未登录用 `local`。
 * - 助理按原文替换，对不上就整组拒绝，不会用旧内容盖掉用户的修改；用户正在编辑时拒绝助理写入，用户保存时以用户的内容为准。
 * - 先写临时文件再改名，崩溃不会留下半份；读不出的文件不覆盖，由界面与主对话告诉用户。
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 整份最多多少字（产品约束）：防止误贴整篇文档。 */
export const MEMORY_MAX = 10_000
/** 用户点进说明框后这么久没有输入，就当已经离开，助理又能改（产品约束）。 */
export const EDITING_MS = 5 * 60_000

/** 去掉像密钥的内容，规则与应用的记忆插件（`plugins/memory/src/redact.rs`）一致。 */
export const redact = (text: string): string => text
  .replace(/sk-[A-Za-z0-9]{20,}/g, '[REDACTED_SECRET]')
  .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_SECRET]')
  .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, 'Bearer [REDACTED_SECRET]')
  .replace(/\b(api[_-]?key|token|secret|password)\b(\s*[:=]\s*)(["']?)[^\s"']{8,}/gi, '$1$2$3[REDACTED_SECRET]')

/** 一处修改：把 `old` 这段原文换成 `text`。`old` 为空是在末尾另起一行加上，`text` 为空是删掉。 */
export interface MemoryEdit {
  old: string
  text: string
}

/** 修改不合规；文字给模型看。 */
export class MemoryRefused extends Error {}
const refuse = (message: string): never => { throw new MemoryRefused(message) }

const tidy = (text: string) => text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim()

/** 按先后做一组替换，返回新的一份；有一处对不上就整组拒绝。原文要在此刻的内容里恰好出现一次，免得改错地方。 */
export function applyEdits(before: string, edits: readonly MemoryEdit[]): string {
  if (!edits.length) refuse('edits is empty')
  let after = before
  for (const edit of edits) {
    const text = redact(edit.text.replace(/\r\n?/g, '\n')).trim()
    const old = edit.old.replace(/\r\n?/g, '\n').trim()
    if (!old) {
      if (!text) refuse('An edit needs old, text or both.')
      after = after ? `${after}\n${text}` : text
      continue
    }
    const at = after.indexOf(old)
    if (at < 0) refuse(`The instructions do not contain "${old.slice(0, 120)}". Nothing was changed. Read them again and copy the passage as it stands.`)
    if (after.indexOf(old, at + 1) >= 0) refuse(`"${old.slice(0, 120)}" appears more than once. Nothing was changed. Include more of the text around it.`)
    after = after.slice(0, at) + text + after.slice(at + old.length)
  }
  after = tidy(after)
  if (after.length > MEMORY_MAX && after.length >= before.length) refuse(`The instructions would be ${String(after.length)} characters long; at most ${String(MEMORY_MAX)} are kept. Nothing was changed. Shorten them first, without changing what the user means.`)
  return after
}

/** `changes.jsonl` 的一行。`undoes` 是撤销了哪一次。 */
export interface ChangeRecord {
  id: string
  at: number
  by: 'user' | 'assistant'
  /** 助理改的：来自哪段对话。 */
  sessionId?: string
  undoes?: string
  before: string
  after: string
}

/** 能撤销的最近一次修改：只撤助理改的；撤销本身与已撤销的跳过，连着撤销就一步步往前退。 */
export function lastUndoable(records: readonly ChangeRecord[]): ChangeRecord | null {
  const undone = new Set(records.flatMap(record => record.undoes ? [record.undoes] : []))
  return records.filter(record => record.by === 'assistant' && !record.undoes && !undone.has(record.id)).at(-1) ?? null
}

/** 账户的目录名：未登录 `local`；含特殊字符的 id 用哈希，不拿它直接拼路径。 */
export const accountSlot = (userId: string | null): string =>
  userId === null ? 'local' : /^[A-Za-z0-9_-]{1,64}$/.test(userId) ? `u-${userId}` : `h-${createHash('sha256').update(userId).digest('hex').slice(0, 32)}`

export class MemoryDamaged extends MemoryRefused {
  constructor(readonly path: string) { super(`The file ${path} cannot be read, so nothing was changed. Tell the user; do not edit the file yourself.`) }
}

export interface MemoryResult { before: string; after: string }

export class MemoryStore {
  /** 写入按顺序来：读、改、写要是一步。 */
  private chain: Promise<unknown> = Promise.resolve()
  /** 用户正在编辑哪个账户的说明、到什么时候自动解除；只在内存里。 */
  private editing: { slot: string; until: number } | null = null

  constructor(readonly root: string) {}

  path(slot: string): string { return join(this.root, slot, 'user.md') }

  /** 读一份；没有文件是空的，读不出时抛 {@link MemoryDamaged}。每次现读：用户可能自己改了文件。 */
  async read(slot: string): Promise<string> {
    const path = this.path(slot)
    try {
      return tidy(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      throw new MemoryDamaged(path)
    }
  }

  /** 用户点进说明框或又输入了（`on`），或点到了别处。 */
  setEditing(slot: string, on: boolean, now = Date.now()): void {
    this.editing = on ? { slot, until: now + EDITING_MS } : null
  }

  /** 助理改。 */
  edit(slot: string, edits: readonly MemoryEdit[], sessionId: string): Promise<MemoryResult> {
    return this.serial(async () => {
      this.checkFree(slot)
      const before = await this.read(slot)
      const after = applyEdits(before, edits)
      if (after !== before) await this.write(slot, { by: 'assistant', sessionId, before, after })
      return { before, after }
    })
  }

  /** 撤销助理最近的一次修改；之后又被改过时不撤，免得盖掉用户的改动。 */
  undo(slot: string, sessionId: string): Promise<MemoryResult> {
    return this.serial(async () => {
      this.checkFree(slot)
      const before = await this.read(slot)
      const last = lastUndoable(await this.records(slot))
      if (!last) return refuse('There is no change of yours to undo.')
      if (before !== last.after) return refuse('The instructions were edited after that change, so it cannot be undone automatically. Change the text instead.')
      await this.write(slot, { by: 'assistant', sessionId, undoes: last.id, before, after: last.before })
      return { before, after: last.before }
    })
  }

  /** 用户在界面上保存：整份换掉。过长时拒绝。 */
  save(slot: string, text: string): Promise<string> {
    return this.serial(async () => {
      const before = await this.read(slot), after = tidy(text)
      if (after.length > MEMORY_MAX) return refuse('too long')
      if (after !== before) await this.write(slot, { by: 'user', before, after })
      return after
    })
  }

  async records(slot: string): Promise<ChangeRecord[]> {
    const content = await readFile(join(this.root, slot, 'changes.jsonl'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    // 崩溃可能留下半行：跳过它，不影响其余的
    return content.split('\n').flatMap(line => {
      try {
        const record = line ? JSON.parse(line) as ChangeRecord : null
        return record && typeof record.before === 'string' && typeof record.after === 'string' ? [record] : []
      } catch { return [] }
    })
  }

  private checkFree(slot: string): void {
    if (this.editing?.slot === slot && Date.now() < this.editing.until) refuse('The user is editing the instructions right now, so nothing was changed. Tell them this was not recorded, and that they can add it themselves or ask you again after they finish.')
  }

  private async write(slot: string, change: Omit<ChangeRecord, 'id' | 'at'>): Promise<void> {
    await mkdir(join(this.root, slot), { recursive: true })
    await this.replace(slot, change.after)
    try {
      // 开头补换行：上次若留下半行，这一条不会接在它后面一起作废
      await appendFile(join(this.root, slot, 'changes.jsonl'), `\n${JSON.stringify({ id: randomUUID(), at: Date.now(), ...change } satisfies ChangeRecord)}\n`, { mode: 0o600 })
    } catch (error) {
      // 记录没写上就撤不回来：连正文一起退回，当作没改成
      await this.replace(slot, change.before)
      throw error
    }
  }

  private async replace(slot: string, text: string): Promise<void> {
    const path = this.path(slot), temp = `${path}.${randomUUID()}.tmp`
    await writeFile(temp, text ? `${text}\n` : '', { mode: 0o600 })
    await rename(temp, path)
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work)
    this.chain = run.catch(() => {})
    return run
  }
}
