/**
 * 当前账户与它的说明（`user.md`）：主动助理的几种会话都从这里取要交给模型的内容，换账户后下一步就用新账户的。
 */
import type { Context } from 'cordis'
import type { ToolExecution } from '@ftai/plugin-sdk/host'
import type {} from '@ftai/plugin-sdk-internal/host'
import { accountSlot, MemoryDamaged, type MemoryEdit, type MemoryResult, type MemoryStore } from './memory.ts'
import { HabitStore } from './habits.ts'
import { habitsContext, memoryContext } from './prompts.ts'
import { startedByUser } from './quotes.ts'

export class Account {
  readonly habits: HabitStore
  private current: Promise<string> | null = null

  /** @param changed - 说明的内容变了。 */
  constructor(private readonly home: Context, readonly memory: MemoryStore, private readonly changed: () => void) { this.habits = new HabitStore(memory.root) }

  /** 当前账户的槽；`currentUserId` 自己等登录恢复完，不会把「还没恢复」当成未登录。 */
  slot(): Promise<string> {
    if (!this.current) {
      const pending = this.home.ftaiAccount.currentUserId().then(accountSlot)
      this.current = pending
      pending.catch(() => { if (this.current === pending) this.current = null })
    }
    return this.current
  }

  switched(userId: string | null): void { this.current = Promise.resolve(accountSlot(userId)) }

  /** 当前账户的说明；文件读不出时为 null。 */
  async read(): Promise<string | null> {
    try {
      return await this.memory.read(await this.slot())
    } catch (error) {
      if (error instanceof MemoryDamaged) return null
      throw error
    }
  }

  /** 评估与回头看的上下文里的一段：整份说明。不带工作习惯：它不能影响提醒什么。 */
  async context(): Promise<string> { return memoryContext(await this.read() ?? '') }

  /** 工单的上下文里的一段：整份说明与工作习惯。`agentCtx` 见 {@link learned}。 */
  async workContext(agentCtx: Context): Promise<string> {
    return [await this.context(), habitsContext(await this.learned(agentCtx))].filter(Boolean).join('\n\n')
  }

  /** 当前账户的工作习惯。用户关掉了应用的记忆时（会话里没有 `memory_read`）不用，内容留着，重新打开后恢复。 */
  async learned(agentCtx: Context): Promise<string[]> {
    // 习惯只是参考，读不出时不能耽误干活
    return await agentCtx.tools.get('memory_read') === undefined ? [] : await this.habits.read(await this.slot()).catch(() => [])
  }

  /** 模型改说明：只在用户发起的一轮里，别人的消息、后台自己跑的都不行。 */
  edit(edits: readonly MemoryEdit[], exec: ToolExecution): Promise<{ instructions: string }> {
    return this.change(slot => this.memory.edit(slot, edits, exec.agent.id), exec)
  }

  undo(exec: ToolExecution): Promise<{ instructions: string }> { return this.change(slot => this.memory.undo(slot, exec.agent.id), exec) }

  private async change(write: (slot: string) => Promise<MemoryResult>, exec: ToolExecution): Promise<{ instructions: string }> {
    if (!startedByUser(await exec.agent.session.readEvents())) throw new Error('The instructions change only in a turn the user started.')
    const { after } = await write(await this.slot())
    this.changed()
    return { instructions: after }
  }
}
