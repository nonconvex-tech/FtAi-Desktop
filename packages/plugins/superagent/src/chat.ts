/**
 * 主对话：用户直接对主动助理说话的地方。每个账户始终只有一段，不出现在应用的会话列表与搜索里，入口是主动助理页。
 *
 * - 会话按需打开：用户打开主动助理页，或助理有话要说时才续上。工具与关口挂好之后才把会话 id 推给页面，保证用户发的第一句就有它们。
 * - 换账户时放手旧会话、换成新账户的那一段；记录都留着，换回来接着聊。
 * - 上下文超过 {@link CONTEXT_MAX} token 时，在一轮结束、会话空闲后压缩，不问用户。模型窗口更小时应用自己的自动压缩先触发。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from 'cordis'
import { createUserMessage, type OwnedAgent, type SessionEvent } from '@ftai/plugin-sdk/host'
import type { Account } from './account.ts'
import { TICKET_PRESET } from './executor.ts'
import { MemoryDamaged } from './memory.ts'
import type { Desk } from './desk.ts'
import { agentOptions, modelOf } from './models.ts'
import { chatContext, chatPrompt } from './prompts.ts'
import { patchState, state, type ChatRecord, type Store } from './store.ts'
import { chatGuard, deskTools, memoryTools, optionsTool } from './tools.ts'
import type { ChatView } from './types.ts'

/** 主对话的上下文超过多少 token 就压缩（产品约束）。 */
export const CONTEXT_MAX = 100_000
/** 用户与助理最后一次来回之后安静这么久，助理才主动开口；用户再说话就重新算（产品约束）。 */
export const QUIET_MS = 2 * 60_000

/** 一次模型调用之后上下文有多长：输入（含缓存命中与写入）加这次的输出，下一次调用都要带上。 */
export function contextTokens(event: SessionEvent): number | null {
  if (event.type !== 'assistant/message') return null
  const { usage } = event.data as { usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number } }
  return usage ? usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) : null
}

/** 模型这次写了给用户看的文字。 */
const assistantText = (event: SessionEvent): boolean => {
  const content = (event.data as { message?: { content?: unknown } }).message?.content
  return Array.isArray(content) && content.some((part: { type?: string; text?: string }) => part.type === 'text' && !!part.text?.trim())
}

export interface ChatDeps {
  changed(): void
  /** 查工单、管工单、查消息。 */
  desk: Desk
  /** 能交代任务的项目。 */
  projects(): Promise<{ path: string; title: string }[]>
  /** 开着的消息来源的名字。 */
  sources(): Promise<string[]>
}

interface Held {
  slot: string
  owned: Promise<OwnedAgent>
  /** 工具挂好了的会话 id；还没好时为 null。 */
  sessionId: string | null
}

export class MainChat {
  private held: Held | null = null
  private slot: string | null = null
  private damaged: string | null = null
  private memory: string | null = null
  private disposed = false
  /** 主对话最近一次有动静的时间；只在内存里。 */
  private activeAt = 0
  /** 这一轮是助理主动开口：不许用任何工具。用户中途插话就解除。 */
  private speaking = false
  /** 主动开口的这一轮写出了内容。 */
  private spoke = false

  constructor(private readonly home: Context, private readonly store: Store, private readonly account: Account, private readonly deps: ChatDeps) {
    void this.refresh()
  }

  view(): ChatView {
    const record = this.slot === null ? undefined : state(this.store).chats[this.slot]
    return {
      sessionId: this.held && this.held.slot === this.slot ? this.held.sessionId : null,
      used: record?.used === true || record?.followedUpAt !== undefined, options: record?.options ?? null, damaged: this.damaged, memory: this.memory,
    }
  }

  /** 重新认账户、看记忆文件读不读得懂，然后通知页面。 */
  async refresh(): Promise<void> {
    try {
      const slot = await this.account.slot()
      let damaged: string | null = null
      this.memory = await this.account.memory.read(slot).catch((error: unknown) => {
        if (error instanceof MemoryDamaged) damaged = error.path
        return null
      })
      this.damaged = damaged
      this.slot = slot
      this.deps.changed()
    } catch (error) {
      this.home.logger.warn(`superagent: read account failed: ${String(error)}`)
    }
  }

  /** 换了账户：先不再给出旧会话，再放手它。 */
  async switched(): Promise<void> {
    const old = this.held
    this.held = null
    this.slot = null
    this.memory = null
    this.deps.changed()
    await old?.owned.then(agent => agent.dispose(), () => {})
    await this.refresh()
  }

  /** 打开（或续上）当前账户的主对话。 */
  async open(): Promise<OwnedAgent> {
    const slot = await this.account.slot()
    if (this.disposed) throw new Error('disposed')
    if (this.held?.slot !== slot) {
      const previous = this.held
      const held: Held = { slot, sessionId: null, owned: (previous ? previous.owned.then(agent => agent.dispose(), () => {}) : Promise.resolve()).then(() => this.start(slot)) }
      this.held = held
      held.owned.then(({ agent }) => { held.sessionId = agent.id; return this.refresh() }, () => { if (this.held === held) this.held = null }).catch(() => {})
    }
    const { owned } = this.held!
    const agent = await owned
    // 打开期间换了账户：这一段不是当前账户的，别往里发
    if (await this.account.slot() !== slot) throw new Error('the account changed')
    // 启动后第一次打开时账户可能还没认完：认完再返回，之后推会话 id 才有依据
    if (this.slot !== slot) await this.refresh()
    return agent
  }

  /** 用户点选并确认的选项：当作用户发了这一条，带 `picked` 标记（文字是模型写的，不能据此改要求）。没发出去时放回来。 */
  async answer(index: number): Promise<void> {
    const { slot } = this
    const options = slot === null ? undefined : state(this.store).chats[slot]?.options
    const text = options?.[index]
    if (slot === null || !options || !text) throw new Error('that option is gone')
    await this.record(slot, { options: null })
    try {
      const { agent } = await this.open()
      await agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', picked: true } }))
    } catch (error) {
      if (!state(this.store).chats[slot]?.options) await this.record(slot, { options })
      throw error
    }
  }

  /**
   * 主动开口说一件事。用户与助理刚来回过、或正在说时返回 `later`；没写出内容（多半是模型不可用）返回 `failed`。
   * `still`：真要开口的那一刻再问一次还要不要说（准备的时候用户可能已经打开了那张工单），不要了返回 `skipped`。
   */
  async say(text: string, still: () => boolean = () => true, now = Date.now()): Promise<'sent' | 'later' | 'skipped' | 'failed'> {
    if (now - this.activeAt < QUIET_MS) return 'later'
    const slot = await this.account.slot()
    const { agent } = await this.open()
    if (await agent.status === 'running' || Date.now() - this.activeAt < QUIET_MS) return 'later'
    if (!still()) return 'skipped'
    this.speaking = true
    this.spoke = false
    try {
      await agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'superagent-chat' } }))
      await agent.whenIdle()
    } finally {
      this.speaking = false
    }
    if (!this.spoke) return 'failed'
    await this.record(slot, { followedUpAt: Date.now() })
    return 'sent'
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const { held } = this
    this.held = null
    await held?.owned.then(agent => agent.dispose(), () => {})
  }

  private async record(slot: string, patch: Partial<ChatRecord>): Promise<void> {
    await patchState(this.store, current => ({ chats: { ...current.chats, [slot]: { ...current.chats[slot], ...patch } } }))
    this.deps.changed()
  }

  private async start(slot: string): Promise<OwnedAgent> {
    // 每段会话自己的计数：换账户、重开后从头来
    const usage = { tokens: 0, replied: false }
    // 模型这一轮给的选项：等回复写完再显示，免得先出现在上一条回复下面
    let offered: string[] | null = null
    const setup = (agentCtx: Context) => {
      const read = async () => await this.account.read() ?? ''
      for (const tool of [
        ...memoryTools({ read, edit: (edits, exec) => this.account.edit(edits, exec), undo: exec => this.account.undo(exec) }, true),
        ...deskTools(this.deps.desk), optionsTool(options => { offered = options }),
      ]) agentCtx.tools.register(tool)
      // 主记忆只读
      agentCtx.tools.restrict({ deny: ['memory_write'] })
      agentCtx.tools.guard(execution => this.speaking ? 'You are only telling the user what changed: write the message without tools.' : chatGuard(execution.arguments, execution.name, this.account.memory.root), { failClosed: true })
      agentCtx.systemPrompt.section({ name: 'superagent-chat', order: 900, text: chatPrompt })
      agentCtx.systemPrompt.context({ name: 'superagent-memory', order: 900, text: async () => chatContext(await this.account.read(), await this.account.learned(agentCtx), (await this.deps.projects()).map(project => ({ ...project, git: existsSync(join(project.path, '.git')) })), state(this.store).settings.mode, state(this.store).locale, await this.deps.sources()) })
      agentCtx.on('session/event', (_session, event) => {
        if (event.type === 'user/message' && (event.data as { source?: { kind?: string } }).source?.kind === 'user') {
          this.activeAt = Date.now()
          this.speaking = false
          if (!state(this.store).chats[slot]?.used) {
            void this.record(slot, { used: true })
          }
        }
        if (event.type === 'assistant/message') {
          if (this.speaking) this.spoke ||= assistantText(event)
          else this.activeAt = Date.now()
          usage.tokens = contextTokens(event) ?? usage.tokens
          usage.replied = true
        }
      })
      agentCtx.on('agent/status', ({ agent, status }) => {
        if (status === 'running' && state(this.store).chats[slot]?.options) void this.record(slot, { options: null })
        if (status !== 'idle' || !usage.replied) return
        usage.replied = false
        const options = offered
        offered = null
        if (options) void this.record(slot, { options })
        void this.refresh()
        if (usage.tokens <= CONTEXT_MAX) return
        usage.tokens = 0
        // 会话恰好又忙起来（用户接着发了）时不压，下一轮结束再看
        void this.home.compaction.compactNow(agent.id).catch((error: unknown) => this.home.logger.warn(`superagent: compact chat failed: ${String(error)}`))
      })
    }
    const id = state(this.store).chats[slot]?.sessionId
    if (id) {
      try {
        return await this.home.agents.resume({ resumeSessionId: id, setup })
      } catch (error) {
        // 只有会话确实不在了才新建；别的失败（如模型清单还没加载）照样报错、下次再续，不能把聊天记录丢下
        if ((error as { code?: unknown }).code !== 'session/not-found') throw error
        this.home.logger.warn('superagent: chat session is gone, starting a new one')
      }
    }
    const options = agentOptions(await modelOf(this.home, state(this.store).settings.execModel, 'execute'))
    const owned = await this.home.agents.create({ listed: false, ...options ? { agentOptions: options } : {}, setup })
    await this.record(slot, { sessionId: owned.agent.id, used: false })
    await this.home.permissionPresets.set(owned.agent.id, TICKET_PRESET).catch((error: unknown) => this.home.logger.warn(`superagent: chat preset failed: ${String(error)}`))
    return owned
  }
}
