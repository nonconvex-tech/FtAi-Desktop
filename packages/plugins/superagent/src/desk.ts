/**
 * 在对话里办事的一面（主对话与普通对话共用）：查工单、交代与管理工单、查消息为什么没提醒，以及在主对话里主动告诉用户工单的进展。
 *
 * - 会改动工单的操作只在用户发起的一轮里能做（{@link startedByUser}），由程序判断；助理自己挑的头一次调用一律拒绝，用户看过名单、下一轮回应之后才做。
 * - 效果与用户在页面上点一样：走的是执行器的同一组方法。
 */
import type { Context } from 'cordis'
import type { ToolExecution } from '@ftai/plugin-sdk/host'
import type { MainChat } from './chat.ts'
import { Paused, type Executor } from './executor.ts'
import { localTime, newsInput, noticeInput, relayNote, STATUS, TICKET_BLOCK, UI_NAMES } from './prompts.ts'
import { calledLastTurn, requestContent, startedByUser } from './quotes.ts'
import { storyLines, type StoryLine } from './revisit.ts'
import { isHandled, lastActive, planSteps, RECORD_KEEP_MS, ticketsOf } from './routing.ts'
import { patchState, state, type Store } from './store.ts'
import { ACT_TOOL, OPTIONS_TOOL, type MessageOutcome, type EndedRecord, type Ticket, type TicketAct, type TicketStatus, type Trigger } from './types.ts'

/** 一次最多给模型看几张工单、几条消息。 */
const TICKETS_MAX = 50
const MESSAGES_MAX = 20
const MESSAGE_CHARS = 300
/** 看一张工单时每句往来最多多少字；说进展时更短。 */
const DETAIL_CHARS = 2000
const NEWS_CHARS = 800
/** 没说成（模型不可用、什么也没写）时隔多久再试。 */
const RETRY_MS = 10 * 60_000
const DAY_MS = 86_400_000

export interface MessageQuery {
  text?: string | undefined
  outcome?: string | undefined
}

/** 给模型看的一条消息与它的去向。 */
export interface MessageInfo {
  source: string
  author: string
  where: string
  at: string
  text: string
  outcome: MessageOutcome
  reason: string | null
  /** 归它的工单的标题：一条消息可以归几个。 */
  tickets: string[]
}

const OUTCOME: Record<Trigger['status'], MessageInfo['outcome']> = {
  ignored: 'ignored', routed: 'ticket', pending: 'not assessed yet', evaluating: 'not assessed yet', held: 'waiting for the user to choose whether to look back', discarded: 'not assessed',
}

/**
 * 查读到过的消息：用空白分开的每个词都要出现在发件人、会话名、正文或来源里，从新到旧最多 {@link MESSAGES_MAX} 条。
 * 没进工单的消息只留 30 天，更早的查不到。
 */
export function findMessages(triggers: readonly Trigger[], ticketTitle: (id: string) => string | undefined, { text, outcome }: MessageQuery): MessageInfo[] {
  const words = (text ?? '').toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return triggers
    // 旧版存下的状态（如 0.16 的 `unfinished`，多次没判断出去向）现在的类型里没有：都按没判断过算，否则一条就让整次查询失败
    .map(trigger => ({ trigger, outcome: OUTCOME[trigger.status] ?? 'not assessed' as const }))
    .filter(item => !outcome || item.outcome === outcome)
    .filter(({ trigger }) => { const all = [trigger.author, trigger.title, trigger.text, trigger.source].join('\n').toLocaleLowerCase(); return words.every(word => all.includes(word)) })
    .sort((a, b) => b.trigger.at - a.trigger.at).slice(0, MESSAGES_MAX)
    .map(({ trigger, outcome: result }) => ({
      source: trigger.source, author: trigger.author, where: trigger.title, at: localTime(trigger.at),
      text: trigger.text.length > MESSAGE_CHARS ? `${trigger.text.slice(0, MESSAGE_CHARS)}…` : trigger.text,
      outcome: result, reason: trigger.reason ?? null, tickets: ticketsOf(trigger).flatMap(id => ticketTitle(id) ?? []),
    }))
}

export interface DeskDeps {
  executor(): Promise<Executor>
  /** 工单能落到的本地仓库（路径 → 项目路径）。 */
  repos(): Promise<Map<string, string>>
}

export class Desk {
  private speaking = false
  private retryAt = 0

  constructor(private readonly home: Context, private readonly store: Store, private readonly deps: DeskDeps) {}

  private get tickets(): Ticket[] { return [...this.store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => !ticket.deleted) }

  private row(ticket: Ticket) {
    return {
      ticket_id: ticket.id, title: ticket.title, status: STATUS[ticket.status], updated: localTime(lastActive(ticket)),
      ...ticket.subtitle ? { now: ticket.subtitle } : {},      ...ticket.repo ? { project: ticket.repo } : {}, ...ticket.byUser ? { from: 'the user asked for it' } : {}, ...ticket.interrupted ? { interrupted: true } : {},
      ...ticket.options?.length ? { reply_options: ticket.options } : {}, ...ticket.done?.length ? { results: ticket.done } : {},
    }
  }

  /** 提议、排队与处理中的全部，与最近 `days` 天有过互动的，最近的在前。没了的工单只剩标题与结果。 */
  list(days: number, now = Date.now()) {
    const since = now - Math.min(Math.max(days, 1) * DAY_MS, RECORD_KEEP_MS)
    const all = this.tickets, known = new Set(all.map(ticket => ticket.id))
    const found = all.filter(ticket => ['suggested', 'queued', 'running'].includes(ticket.status) || lastActive(ticket) >= since).sort((a, b) => Number(isHandled(a)) - Number(isHandled(b)) || lastActive(b) - lastActive(a))
    const older = state(this.store).endedRecords.filter(record => !known.has(record.id) && record.endedAt >= since).sort((a, b) => b.endedAt - a.endedAt)
    return {
      tickets: found.slice(0, TICKETS_MAX).map(ticket => this.row(ticket)), deleted: older.slice(0, TICKETS_MAX).map(oldRow),
      ...found.length > TICKETS_MAX || older.length > TICKETS_MAX ? { truncated: true } : {},
    }
  }

  private async lines(ticket: Ticket, chars: number): Promise<StoryLine[]> {
    return ticket.sessionId ? this.home.sessionQuery.readSession(ticket.sessionId).then(log => storyLines(log.events, chars), () => []) : []
  }

  async read(id: string) {
    const ticket = this.store.table('tickets').get(id)
    if (!ticket) {
      const record = state(this.store).endedRecords.find(item => item.id === id)
      if (!record) throw new Error(`no ticket ${id}; list them without ticket_id`)
      return { ...oldRow(record), note: 'Deleted; only this is left.' }
    }
    const origin = ticket.triggerIds.map(item => this.store.table('triggers').get(item)).find(item => item !== undefined)
    return {
      ...this.row(ticket), summary: ticket.judgment, steps: ticket.steps ?? [],
      ...origin ? { raised_by: `${origin.author} in ${origin.title} (${origin.source}, ${origin.kind}), ${localTime(origin.at)}`, ...origin.url ? { url: origin.url } : {} } : {},
      conversation: (await this.lines(ticket, DETAIL_CHARS)).map(line => `${localTime(line.at)} ${line.who === 'you' ? 'ticket' : 'user'}: ${line.text}`),
    }
  }

  messages(query: MessageQuery) {
    const triggers = [...this.store.table('triggers').entries()].map(([, trigger]) => trigger)
    return { messages: findMessages(triggers, id => this.store.table('tickets').get(id)?.title ?? state(this.store).endedRecords.find(record => record.id === id)?.title, query) }
  }

  async start(input: { title: string; summary: string; steps?: string[] | undefined; repo?: string | undefined; excerpts?: string[] | undefined }, exec: ToolExecution) {
    const events = await exec.agent.session.readEvents()
    const request = requestContent(events, (input.excerpts ?? []).filter(text => text.trim()))
    if ('error' in request) throw new Error(request.error)
    const title = input.title.trim(), summary = input.summary.trim()
    if (!title || !summary) throw new Error('title and summary are required')
    if (input.repo && !(await this.deps.repos()).has(input.repo)) throw new Error('repo is not a git repository of the app. Leave it out for work that needs no repository, and name the folder in summary.')
    const ticket = await (await this.deps.executor()).create({ title, summary, steps: planSteps(input.steps) ?? [], repo: input.repo ?? null, request: request.content })
    return { ticket_id: ticket.id, title: ticket.title, status: 'started; it runs in the background', next: `To the user it is an "item" (in Chinese 事项, never 工单). End your reply with a link to it: a fenced code block with the language ${TICKET_BLOCK} and only the ticket id in it.` }
  }

  /** 逐张操作，一张不成不影响其余的。 */
  async act(input: { action: TicketAct; chosen_by: 'user' | 'you'; ticket_ids: string[]; excerpts?: string[] | undefined; context?: string | undefined }, exec: ToolExecution) {
    const events = await exec.agent.session.readEvents()
    if (!startedByUser(events)) throw new Error('Tickets change only in a turn the user started.')
    const ids = [...new Set(input.ticket_ids)]
    if (!ids.length) throw new Error('ticket_ids is empty')
    // 助理自己挑的先给用户看名单：只靠提示词拦不住。上一轮没被这样拒过、也没给过选项就不动
    if (input.chosen_by === 'you' && !calledLastTurn(events, ACT_TOOL, args => args.chosen_by === 'you') && !calledLastTurn(events, OPTIONS_TOOL)) {
      throw new Error('Nothing was done: the user has not seen which tickets you chose. Name them in your reply, say what you would do, and wait for the answer. Once the user agrees in their next message, call this again.')
    }
    const executor = await this.deps.executor()
    const request = input.action === 'reply' ? requestContent(events, (input.excerpts ?? []).filter(text => text.trim())) : null
    if (request && 'error' in request) throw new Error(request.error)
    const run = async (id: string): Promise<string> => {
      switch (input.action) {
        case 'start': await executor.accept(id); return 'started'
        case 'leave': await executor.leave(id); return 'put away; new messages about it are ignored, and it goes on when the user replies in it'
        case 'continue': await executor.resume(id); return 'continued'
        case 'reply': return await executor.tell(id, request!.content, relayNote(input.context?.trim() ?? ''), { forwardedFrom: exec.agent.id, ...request!.picked ? { picked: true } : {} }) === 'sent'
          ? 'passed on; it goes on in the ticket' : 'kept; the ticket gets it when it starts'
      }
    }
    const results = []
    for (const id of ids) {
      const ticket = this.store.table('tickets').get(id)
      if (!ticket) { results.push({ ticket_id: id, ok: false, result: 'no such ticket; list them first' }); continue }
      try {
        results.push({ ticket_id: id, title: ticket.title, ok: true, result: await run(id) })
      } catch (error) {
        const status: TicketStatus = this.store.table('tickets').get(id)?.status ?? ticket.status
        results.push({ ticket_id: id, title: ticket.title, ok: false, result: error instanceof Paused
          ? 'every message source is off, so tickets from messages are paused; the user turns on any source first, under "' + UI_NAMES[state(this.store).locale ?? 'en-US'].custom + '"'
          : `not possible while the ticket is: ${STATUS[status]}` })
      }
    }
    return { results }
  }

  /**
   * 有进展就在主对话里说：一张工单一条，一条一条来，用户刚聊过或正在聊时先等着（`MainChat.say`）。同一次进展只说一次；写的时候又变了的再说最新的。
   * 工单这一轮还没说完时先不提，免得漏掉它最后的回复。变化时与每分钟都会来看一次。
   */
  async speak(chat: MainChat, now = Date.now()): Promise<void> {
    if (this.speaking || now < this.retryAt) return
    this.speaking = true
    try {
      const { notice, locale } = state(this.store)
      if (notice) {
        const result = await chat.say(noticeInput(notice.waiting, locale))
        if (result === 'later') return
        // 没说成（多半是模型不可用）：留着，过会儿再说
        if (result === 'failed') { this.retryAt = Date.now() + RETRY_MS; return }
        await patchState(this.store, { notice: null })
      }
      const told = new Set<string>()
      while (true) {
        const executor = await this.deps.executor()
        const next = this.tickets.filter(ticket => ticket.news && ticket.status !== 'running' && ticket.status !== 'queued' && !told.has(ticket.id)).sort((a, b) => a.news!.at - b.news!.at)
        const ready = await Promise.all(next.map(ticket => executor.settled(ticket.id)))
        const ticket = next.find((_, index) => ready[index])
        if (!ticket) return
        const result = await chat.say(newsInput(ticket, (await this.lines(ticket, NEWS_CHARS)).slice(-3), locale), () => !!this.store.table('tickets').get(ticket.id)?.news)
        if (result === 'later') return
        if (result === 'failed') { this.retryAt = Date.now() + RETRY_MS; return }
        told.add(ticket.id)
        if (result === 'sent') await this.store.table('tickets').update(ticket.id, current => ({ ...current, toldAt: ticket.news!.at, ...current.news?.at === ticket.news!.at ? { news: null } : {} }))
      }
    } catch (error) {
      // 会话打不开或模型不可用：都留着，过会儿再说
      this.retryAt = Date.now() + RETRY_MS
      this.home.logger.warn(`superagent: tell news failed: ${String(error)}`)
    } finally {
      this.speaking = false
    }
  }
}

const oldRow = (record: EndedRecord) => ({ ticket_id: record.id, title: record.title, status: STATUS[record.status], updated: localTime(record.endedAt), ...record.done?.length ? { results: record.done } : {} })
