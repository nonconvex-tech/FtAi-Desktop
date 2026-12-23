/**
 * 回头看：用户切回应用时，在一个干净、不列出的会话里看一遍等着用户的工单与用户说过的话，最多挑一张交给它自己的会话接着推进
 * （`Executor.revisit`），并把学到的习惯记进账号记忆。提不提、隔多久再提都由模型判断，这里没有按天数提醒的规则。
 *
 * - 一天（本机时区）最多一次，只为控制用量。没有等着用户的工单、用户也没在工单里说过话时不调模型。
 * - 评估读的是不可信的事件，不能写记忆；这里能写，所以每次新开会话，只给工单的经过与用户的原话（起因的正文不给），工具只有挑工单与读写记忆。
 *   记忆只准写账号级：评估看不到各仓库自己的记忆，项目的习惯写明是哪个项目。
 * - 「回看」（`lookback`）是另一件事：补读最近 24 小时的来源。
 */
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from 'cordis'
import { createUserMessage, type SessionEvent } from '@ftai/plugin-sdk/host'
import { agentOptions, modelOf } from './models.ts'
import { revisitInput, revisitPrompt, type TicketStory } from './prompts.ts'
import { isLive } from './routing.ts'
import { patchState, state, type Store } from './store.ts'
import { revisitTool } from './tools.ts'
import type { Ticket } from './types.ts'
import { isRunning } from './feed-on.ts'

const TIMEOUT_MS = 120_000
/** 已结束的工单最多带几张、每张工单最多带几句往来、每句多少字（留一头一尾：助理问用户的话在末尾）。 */
const ENDED_LIMIT = 20
const LINES_LIMIT = 12
const LINE_CHARS = 400
const TOOLS = ['superagent_revisit', 'memory_read', 'memory_write']

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()

/** 能回头看的工单：在等用户、有会话。上一轮是被停下的（页面给「继续」）不算：那是用户停的，或已经自动续过。 */
export const canRevisit = (ticket: Ticket) =>
  (ticket.status === 'waiting' || ticket.status === 'ready' || ticket.status === 'blocked') && !!ticket.sessionId && !ticket.interrupted

export interface StoryLine {
  at: number
  who: 'you' | 'user'
  text: string
}

/** 会话里的往来：用户自己发的每一句，与助理每一轮最后的回复。插件发进去的说明、事件不算用户的话。 */
export function storyLines(events: readonly SessionEvent[]): StoryLine[] {
  const lines: StoryLine[] = []
  let reply: StoryLine | null = null
  const flush = () => { if (reply) lines.push(reply); reply = null }
  const text = (content: unknown) => (Array.isArray(content) ? content : [])
    .map((part: { type?: string; text?: string }) => part.type === 'text' ? part.text ?? '' : '').join('').replace(/\s+/g, ' ').trim()
  for (const event of events) {
    if (event.type === 'user/message') {
      const message = event.data as { source?: { kind?: string }; content?: unknown }
      const kind = message.source?.kind
      if (kind !== 'user' && kind !== 'superagent-ticket') continue
      flush()
      const said = text(message.content)
      if (kind === 'user' && said) lines.push({ at: event.time, who: 'user', text: said })
    } else if (event.type === 'assistant/message') {
      const said = text((event.data as { message?: { content?: unknown } }).message?.content)
      if (said) reply = { at: event.time, who: 'you', text: said }
    }
  }
  flush()
  return lines.slice(-LINES_LIMIT).map(line => line.text.length > LINE_CHARS ? { ...line, text: `${line.text.slice(0, LINE_CHARS / 2)}…${line.text.slice(-LINE_CHARS / 2)}` } : line)
}

export interface RevisitorDeps {
  /** 交给工单自己的会话接着推进。 */
  revisit(ticketId: string, reason: string): Promise<void>
  /** 执行位置都占满了：这时不看，也不算今天看过，下次切回应用再看。 */
  full(): Promise<boolean>
}

export class Revisitor {
  private running = false
  private readonly stop = new AbortController()

  constructor(private readonly home: Context, private readonly store: Store, private readonly deps: RevisitorDeps, private readonly timeoutMs = TIMEOUT_MS) {}

  dispose(): void { this.stop.abort() }

  /** 用户切回应用时调用；今天看过、正在看、来源全关着、执行位置占满时什么也不做。 */
  async run(now = Date.now()): Promise<void> {
    const { revisitedAt } = state(this.store)
    if (this.running || this.stop.signal.aborted || !isRunning(state(this.store)) || (revisitedAt !== null && sameDay(revisitedAt, now))) return
    this.running = true
    try {
      if (await this.deps.full()) return
      const picked = await this.look(now)
      if (picked && !this.stop.signal.aborted) await this.deps.revisit(picked.id, picked.reason)
    } catch (error) {
      // 会话起不来（如没登录、模型清单还在加载）：没记下时间，下次切回来再试
      this.home.logger.warn(`superagent: revisit failed: ${String(error)}`)
    } finally {
      this.running = false
    }
  }

  private async story(ticket: Ticket): Promise<TicketStory> {
    const origin = ticket.triggerIds.map(id => this.store.table('triggers').get(id)).find(item => item !== undefined) ?? null
    // 会话被删了、读不出：只给记录里有的
    const lines = ticket.sessionId ? await this.home.sessionQuery.readSession(ticket.sessionId).then(log => storyLines(log.events), () => []) : []
    return { ticket, origin, lines }
  }

  private async look(now: number): Promise<{ id: string; reason: string } | null> {
    const all = [...this.store.table('tickets').entries()].map(([, ticket]) => ticket)
    const open = await Promise.all(all.filter(canRevisit).map(ticket => this.story(ticket)))
    const ended = await Promise.all(all.filter(ticket => !isLive(ticket)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, ENDED_LIMIT).map(ticket => this.story(ticket)))
    if (!open.length && !ended.some(story => story.lines.some(line => line.who === 'user'))) return null
    const offered = new Set(open.map(story => story.ticket.id))
    let picked: { id: string; reason: string } | null = null
    const options = agentOptions(await modelOf(this.home, state(this.store).settings.evalModel, 'assess'))
    const { agent, dispose } = await this.home.agents.create({
      listed: false,
      ...options ? { agentOptions: options } : {},
      setup: agentCtx => {
        agentCtx.tools.register(revisitTool((id, reason) => {
          if (!offered.has(id)) throw new Error('ticket_id is not one of the open tickets listed')
          if (picked && picked.id !== id) throw new Error('only one ticket per look back')
          picked = { id, reason }
        }))
        agentCtx.tools.restrict({ allow: TOOLS })
        agentCtx.tools.guard(execution => execution.name === 'memory_write' && (execution.arguments as { scope?: string } | null)?.scope !== 'account'
          ? 'Use scope account here; name the project in the memory when it is about one project.' : undefined, { failClosed: true })
        agentCtx.systemPrompt.section({ name: 'superagent-revisit', order: 900, text: async () => revisitPrompt(await agentCtx.tools.get('memory_write') !== undefined) })
      },
    })
    try {
      await this.home.permissionPresets.set(agent.id, 'read-only')
      await patchState(this.store, { revisitedAt: now })
      await agent.followup(createUserMessage({ content: [{ type: 'text', text: revisitInput(open, ended, now) }], source: { kind: 'superagent-revisit' } }))
      const timer = new AbortController()
      const signal = AbortSignal.any([timer.signal, this.stop.signal])
      const finished = await Promise.race([agent.whenIdle().then(() => true), sleep(this.timeoutMs, false, { signal }).catch(() => false)])
      timer.abort()
      if (!finished) {
        await agent.cancel({ kind: 'hook', reason: 'superagent-timeout' }).catch(() => {})
        return null
      }
      return picked
    } finally {
      await dispose().catch(() => {})
    }
  }
}
