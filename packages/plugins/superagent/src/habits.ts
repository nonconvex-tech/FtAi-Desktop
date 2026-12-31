/**
 * 工作习惯：助理从用户在各工单里的选择中总结，不问、不通知，界面上也不展示。与用户说的「指令」（`memory.ts`）分开存，效力低于指令。
 *
 * - 每个账户一份 `habits.json`，与 `user.md` 同一个目录，所以会话里的文件工具同样碰不到它。只有总结习惯的后台会话能写。
 * - 只留「做事方式」：能不能不问就做、要不要提醒猜错了会越权或漏消息，只听用户明说的。只在提示词里写「不要记」拦不住，
 *   所以让模型给每条标明类别，由 {@link keepHabits} 丢掉其余的。
 * - 只交给工单会话与主对话；评估会话不给，从机制上保证不会因此少提醒用户。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { redact } from './memory.ts'

/** 最多几条、每条最多多少字、至少几张不同的工单里有同样的选择（产品约束）。 */
export const HABITS_MAX = 20
export const HABIT_CHARS = 200
export const EVIDENCE_MIN = 3

export const HABIT_KINDS = ['permission', 'attention', 'fact', 'work'] as const
export type HabitKind = typeof HABIT_KINDS[number]

/** 模型交回的一条。`tickets` 是依据的工单；沿用已有的写它的编号（`k1` 起）。 */
export interface HabitEntry {
  kind: HabitKind
  text: string
  tickets: string[]
}

/** 不合规；文字给模型看。 */
export class HabitsRefused extends Error {}
const refuse = (message: string): never => { throw new HabitsRefused(`${message} Nothing was saved; correct it and send the whole list again.`) }

/**
 * 模型交回的整份清单 → 要存的整份：不是做事方式的丢掉；沿用已有的一条时用原文，免得一次次转述走样；新写的、改写或合并旧的用模型的文字，都要有依据。
 * 有一条不合规就整份拒绝。`offered` 是给模型看过、用户在里面说过话的工单。
 */
export function keepHabits(entries: readonly HabitEntry[], before: readonly string[], offered: ReadonlySet<string>): string[] {
  const kept = entries.filter(entry => entry.kind === 'work').map(entry => {
    const sources = [...new Set(entry.tickets)]
    const old = sources.flatMap(id => /^k\d+$/.test(id) ? [before[Number(id.slice(1)) - 1] ?? refuse(`There is no habit ${id}.`)] : [])
    if (old.length === 1 && sources.length === 1) return old[0]!
    const text = redact(entry.text.replace(/\s+/g, ' ').trim())
    if (!text) refuse('An entry has no text.')
    if (text.length > HABIT_CHARS) refuse(`"${text.slice(0, 60)}" is longer than ${String(HABIT_CHARS)} characters.`)
    const evidence = sources.filter(id => offered.has(id)).length
    // 合并旧的也要：不然引用两条旧的就能写进任意内容
    if (evidence < EVIDENCE_MIN) refuse(`"${text.slice(0, 60)}" needs at least ${String(EVIDENCE_MIN)} different tickets from the list. To keep a habit as it is, give only its own key.`)
    return text
  })
  const unique = [...new Set(kept)]
  if (unique.length > HABITS_MAX) refuse(`At most ${String(HABITS_MAX)} habits are kept; merge or drop the least useful ones.`)
  return unique
}

export class HabitStore {
  /** @param root - 记忆目录，与 `MemoryStore` 同一个。 */
  constructor(private readonly root: string) {}

  private path(slot: string): string { return join(this.root, slot, 'habits.json') }

  /**
   * 没有文件是空的；磁盘暂时读不了时抛出，由调用方放弃这一次，免得把空清单写回去。
   * 内容坏了的改名留在原处（`habits.json.<时间>.damaged`），再从空的重新总结。
   */
  async read(slot: string): Promise<string[]> {
    const path = this.path(slot)
    const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '[]'
      throw error
    })
    try {
      const value: unknown = JSON.parse(text)
      if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value
    } catch { /* 下面按损坏处理 */ }
    await rename(path, `${path}.${String(Date.now())}.damaged`)
    return []
  }

  /** 整份换掉；先写临时文件再改名，崩溃不会留下半份。只有回头看会写，它一次只跑一趟，不用排队。 */
  async write(slot: string, habits: readonly string[]): Promise<void> {
    const path = this.path(slot), temp = `${path}.${randomUUID()}.tmp`
    await mkdir(dirname(path), { recursive: true })
    await writeFile(temp, `${JSON.stringify(habits, null, 2)}\n`, { mode: 0o600 })
    await rename(temp, path)
  }
}
