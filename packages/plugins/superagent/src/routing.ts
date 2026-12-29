/**
 * 事件的去向（不调模型的部分）：本地准入、按规则直接转给已有工单、记录主会话给的去向。
 * 外部动作（开会话）不在这里：只改记录，由执行一侧按记录去做。
 */
import { repoOfThread } from './repos.ts'
import { isFeedOn } from './settings.ts'
import { patchState, state, type Store } from './store.ts'
import { shortList } from './tools.ts'
import { TICKET_PRIORITIES, type EndedRecord, type Settings, type Ticket, type TicketPriority, type TicketStatus, type Trigger } from './types.ts'
import { isRunning } from './feed-on.ts'

/** 不用用户管的：页面收进「已处理」。不是终点，用户回复一句或有新情况就接着做。 */
export const HANDLED: readonly TicketStatus[] = ['done', 'dropped', 'dismissed']
export const isHandled = (ticket: Pick<Ticket, 'status'>) => HANDLED.includes(ticket.status)

/** 最后一次互动的时间；旧记录没记过的用最近一次汇报、收起或更新的时间。 */
export const lastActive = (ticket: Pick<Ticket, 'activeAt' | 'reportedAt' | 'endedAt' | 'updatedAt'>): number =>
  ticket.activeAt ?? ticket.endedAt ?? ticket.reportedAt ?? ticket.updatedAt

/** 多久没有互动就算放下了（产品约束）：同一件事的新消息另开工单，应用左侧栏不再列出它的对话，也不再回头看。 */
export const ACTIVE_MS = 7 * 24 * 60 * 60 * 1000

/** 能接同一件事的新消息：正在做的、7 天内有互动的（收进「已处理」的也算，没开过工就收起的提议除外），与还没同意的提议（多久都算，只更新内容）。不再跟进的不接。 */
export const isAttachable = (ticket: Ticket, now: number): boolean => !ticket.deleted && ticket.status !== 'dismissed' && (!isHandled(ticket) || ticket.sessionId !== null)
  && (ticket.status === 'suggested' || ticket.status === 'queued' || ticket.status === 'running' || now - lastActive(ticket) <= ACTIVE_MS)

/** 事件归哪些工单（旧记录只有一个 `ticketId`）。 */
export const ticketsOf = (trigger: Pick<Trigger, 'ticketIds' | 'ticketId'>): string[] => trigger.ticketIds ?? (trigger.ticketId ? [trigger.ticketId] : [])

/**
 * 工单 `id` 退回这个事件之后的样子：同时给了别的工单的由它们接着处理，否则重新评估。
 * 上一次评估的失败与漏答记录清掉：留着时 24 小时从那次失败算起，再断网一两次就作废了。
 */
export function handedBack(trigger: Trigger, id: string, reason: string): Trigger {
  const { misses, failures, failedAt, retryAt, ...rest } = trigger
  const left = ticketsOf(trigger).filter(owner => owner !== id)
  return { ...rest, status: left.length ? 'routed' : 'pending', ticketIds: left, ticketId: null, rejectedBy: [...trigger.rejectedBy, id], handedBack: reason }
}

/** 从同一条消息拆出的其他工单（不论结没结束）：执行时只做自己那份。 */
export function siblingTickets(store: Store, ticketId: string, triggerIds: readonly string[]): Ticket[] {
  const ids = new Set(triggerIds.flatMap(id => { const trigger = store.table('triggers').get(id); return trigger ? ticketsOf(trigger) : [] }))
  return [...ids].filter(id => id !== ticketId).map(id => store.table('tickets').get(id)).filter((item): item is Ticket => item !== undefined)
}

/** 结果摘要保留多久（产品约定 90 天）：过期的删掉。工单本身不自动删。 */
export async function pruneRecords(store: Store, now: number): Promise<void> {
  if (state(store).endedRecords.some(record => now - record.endedAt > RECORD_KEEP_MS)) {
    await patchState(store, current => ({ endedRecords: current.endedRecords.filter(record => now - record.endedAt <= RECORD_KEEP_MS) }))
  }
}

/**
 * 删掉工单。归它的消息留着、改记为无需处理，不删：来源会重读最近的消息（如聊天归档每轮往回读 1 小时），删了会被当成新消息又开出一个工单。
 * `remember`：用户删掉它的对话时留一行结果作前情；移除项目、来源时不留。
 */
export async function deleteTicket(store: Store, id: string, remember: boolean): Promise<void> {
  const tickets = store.table('tickets'), triggers = store.table('triggers')
  const ticket = tickets.get(id)
  if (!ticket) return
  if (remember) {
    const record = resultOf(store, ticket)
    await patchState(store, current => ({ endedRecords: [...current.endedRecords, record] }))
  }
  for (const [key, trigger] of triggers.entries()) {
    const owners = ticketsOf(trigger)
    if (!owners.includes(id)) continue
    const left = owners.filter(owner => owner !== id)
    await triggers.put(key, { ...trigger, ticketIds: left, ticketId: null, ...left.length ? {} : { status: 'ignored' as const, reason: `Its ticket "${ticket.title}" was removed${ticket.done?.length ? `: ${ticket.done.join('; ')}` : ''}.`.slice(0, REASON_CHARS) } })
  }
  await tickets.delete(id)
}

/**
 * 助理自己收起一条没执行的提议（查明不用做了）：进「已处理」，`reason` 是原因，给以后的评估作前情。跟用户提过的才再说一声。
 * 用户刚点了执行的不动，返回 false。
 */
export async function retire(store: Store, id: string, now: number, reason?: string): Promise<boolean> {
  const tickets = store.table('tickets')
  if (!tickets.get(id)) return false
  let suggested = false
  await tickets.update(id, ticket => {
    suggested = ticket.status === 'suggested'
    return suggested ? { ...ticket, status: 'dropped', updatedAt: now, endedAt: now, activeAt: now, news: ticket.toldAt === undefined ? null : { at: now }, ...reason ? { done: [reason] } : {} } : ticket
  })
  return suggested
}

/** 工单的消息来自哪些来源。用户亲自交代的没有。 */
export function sourcesOf(store: Store, id: string): string[] {
  return [...new Set([...store.table('triggers').entries()].flatMap(([, trigger]) => ticketsOf(trigger).includes(id) ? [trigger.source] : []))]
}

/** 移除来源 `removed` 之后要删掉的工单：消息全部来自移除了的来源；还剩任意一个来源、或用户亲自交代的留着。`present` 是还列着的来源。 */
export function ticketsOnlyFrom(store: Store, removed: string, present: ReadonlySet<string>): Ticket[] {
  return [...store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => {
    if (ticket.byUser || ticket.deleted) return false
    const sources = sourcesOf(store, ticket.id)
    return sources.includes(removed) && sources.every(source => source === removed || !present.has(source))
  })
}

/** 关着的来源里排队的、等用户决定回看的消息一律作废：再打开时只看打开之后的，不补评。最后一个来源关掉时也一样。 */
export async function dropClosed(store: Store): Promise<void> {
  const triggers = store.table('triggers')
  const { settings } = state(store)
  for (const [id, trigger] of triggers.entries()) {
    if ((trigger.status === 'pending' || trigger.status === 'held') && !isFeedOn(settings, trigger.source)) await triggers.put(id, { ...trigger, status: 'discarded', reason: SOURCE_OFF })
  }
}

/** 结果摘要保留多久、前情最多附几件（产品约束）。 */
export const RECORD_KEEP_MS = 90 * 24 * 60 * 60 * 1000
export const RELATED_MAX = 5
/** 每批评估最多带几件「不再跟进」的事，最近的在前。 */
const MUTED_MAX = 20

function resultOf(store: Store, ticket: Ticket): EndedRecord {
  return {
    id: ticket.id, title: ticket.title, repo: ticket.repo, threads: ticket.threads, source: store.table('triggers').get(ticket.triggerIds[0] ?? '')?.source ?? null,
    status: ticket.status, endedAt: lastActive(ticket), done: ticket.done ?? null,
  }
}

const allTickets = (store: Store): Ticket[] => [...store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => !ticket.deleted)

/**
 * 相关的旧工单（前情）：放下了的、收进「已处理」的工单与没了的工单留下的记录合在一起，按 `match` 挑，90 天内、从新到旧，最多 {@link RELATED_MAX} 件。
 * 只给客观结果（标题、状态、时间、交回的 `done`），不让模型从中总结经验。`skip` 是已经在别处列给模型的。
 */
export function relatedTickets(store: Store, now: number, match: (record: EndedRecord) => boolean, skip: ReadonlySet<string>): EndedRecord[] {
  const known = allTickets(store).filter(ticket => isHandled(ticket) || (now - lastActive(ticket) > ACTIVE_MS && !['suggested', 'queued', 'running'].includes(ticket.status)))
    .map(ticket => resultOf(store, ticket))
  const ids = new Set(known.map(record => record.id))
  return [...known, ...state(store).endedRecords.filter(record => !ids.has(record.id))]
    .filter(record => !skip.has(record.id) && now - record.endedAt <= RECORD_KEEP_MS && match(record))
    .sort((a, b) => b.endedAt - a.endedAt).slice(0, RELATED_MAX)
}

/** 能接新消息的工单。 */
export const attachableTickets = (store: Store, now: number): Ticket[] => allTickets(store).filter(ticket => isAttachable(ticket, now))

/** 用户说了不再跟进的事，90 天内的，最近的在前：同一件事的新消息忽略。 */
const allMuted = (store: Store, now: number): Ticket[] => allTickets(store)
  .filter(ticket => ticket.status === 'dismissed' && now - lastActive(ticket) <= RECORD_KEEP_MS)
  .sort((a, b) => lastActive(b) - lastActive(a))

/** 其中给模型判断的，最多 {@link MUTED_MAX} 件。线程就是任务的按线程认、不经模型，不受件数限制（{@link admit}）。 */
export const mutedTickets = (store: Store, now: number): Ticket[] => allMuted(store, now).slice(0, MUTED_MAX)

/** 把事件转进工单：记到工单的待交付列表，由执行一侧交给会话。 */
export async function attach(store: Store, trigger: Trigger, ticketId: string, now: number): Promise<void> {
  // 现读：同一条消息可能刚归了别的工单
  const current = store.table('triggers').get(trigger.id) ?? trigger
  await store.table('triggers').put(trigger.id, { ...current, status: 'routed', ticketIds: [...ticketsOf(current), ticketId], ticketId: null })
  await store.table('tickets').update(ticketId, ticket => ({
    ...ticket, updatedAt: now, activeAt: now, inbox: [...ticket.inbox, trigger.id], threads: ticket.threads.includes(trigger.thread) ? ticket.threads : [...ticket.threads, trigger.thread],
  }))
}

/**
 * 待评估的事件过一遍不调模型的步骤，返回要交给主会话的一批（按时间先后）：
 * - 来源说线程就是任务（`threadIsTask`，如 GitLab 的同一 Issue 或 MR）的事件落在已开工工单的线程上时直接转过去；退回过它的工单不算。
 *   落在提议上的交给评估（由它挂回提议并重写），只有线程已结束（`ends`，如关闭或合并）时直接收起。
 *   线程上有几个工单时交给评估判断归哪个；线程已结束的例外，和每个工单都有关，全部转过去。
 *   线程上只有用户说了不再跟进的工单时直接忽略。
 * - 没评估成、还没到再试时间（`retryAt`）的这次不取；失败过的线程排在没失败过的后面，免得一个总失败的线程挡住别的。
 * 这一步对全部待评估的事件都做；剩下的按线程分组，一批只交一个线程（最多 `limit` 个）：
 * 有高优先级事件的线程先评估，按其中最早一条高优先级事件的时间排；其余线程按最早一条事件的时间排。
 * 这样私聊、@我不会被群聊的积压挡住；主会话只有一个，一批一个线程，它看到的上下文也更清楚。
 * 不设每日上限：主会话一次只跑一批、积压的并进下一批，调用次数随时间而不随消息条数增长。
 * 来源已在设置里关掉的待评估事件（关之前读进来的）先作废（{@link dropClosed}）。
 */
export async function admit(store: Store, now: number, limit = Infinity): Promise<Trigger[]> {
  const triggers = store.table('triggers')
  await dropClosed(store)
  if (!isRunning(state(store))) return []
  const pending = [...triggers.entries()].map(([, trigger]) => trigger).filter(trigger => trigger.status === 'pending' && (trigger.retryAt ?? 0) <= now)
    .sort((a, b) => a.at - b.at)
  let tickets = attachableTickets(store, now)
  const muted = new Set(allMuted(store, now).flatMap(ticket => ticket.threads))
  // 线程 → 候选（按时间先后，pending 已排序）
  const threads = new Map<string, Trigger[]>()
  for (const trigger of pending) {
    if (!isRunning(state(store))) return []
    const onThread = trigger.threadIsTask ? tickets.filter(ticket => ticket.threads.includes(trigger.thread)) : []
    if (trigger.threadIsTask && !onThread.length && muted.has(trigger.thread)) {
      await triggers.put(trigger.id, { ...trigger, status: 'ignored', reason: MUTED })
      continue
    }
    const owners = (onThread.length > 1 && !trigger.ends ? [] : onThread).filter(ticket => !trigger.rejectedBy.includes(ticket.id))
    // 落在提议上的后续消息先交给评估：评估把它挂回这条提议时一并重写开场白与打算（`applyRoute`）。
    // 线程已结束（Issue / MR 关闭或合并）的除外：提议还没开会话，没有模型能去核实，原来的请求已经结束，直接收起（{@link retire}）
    if (owners.length && (owners[0]!.status !== 'suggested' || trigger.ends)) {
      for (const owner of owners) {
        await attach(store, trigger, owner.id, now)
        // 开了会话的工单由执行模型核实后自己交回。升级前存下、没有这两个字段的事件交给评估
        if (owner.status === 'suggested') {
          await retire(store, owner.id, now, trigger.text)
          tickets = tickets.filter(ticket => ticket !== owner)
        }
      }
      continue
    }
    threads.set(trigger.thread, [...(threads.get(trigger.thread) ?? []), trigger])
  }
  // 排序键：[失败过, 没有高优先级, 时间]，高优先级线程用最早一条高优先级事件的时间
  const key = (items: Trigger[]): [number, number, number] => {
    const high = items.find(item => item.priority === 'high')
    return [items.some(item => item.failures) ? 1 : 0, high ? 0 : 1, (high ?? items[0]!).at]
  }
  const [picked] = [...threads.values()].sort((a, b) => {
    const [ka, kb] = [key(a), key(b)]
    return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2]
  })
  // 够一批了：剩下的留到下一批
  return (picked ?? []).slice(0, limit)
}

/** 主会话给一个事件的去向（`superagent_route` 的一项）。 */
export interface RouteDecision {
  trigger_id: string
  kind: 'ignore' | 'accept' | 'attach'
  reason: string
  /** accept 与挂到建议上的 attach：开场白（助理口吻，谁、在哪、什么事与打算）。 */
  summary?: string
  /** accept 与挂到建议上的 attach：「我会这样做」，1–3 条。 */
  steps?: string[]
  /** accept：工单标题；挂到建议上的 attach：要做的事变了时的新标题。 */
  title?: string
  /** accept：执行先后，没给按 normal；attach：这条消息改变了先后时才给。 */
  priority?: string
  /** accept：在本机靠什么做（列出的仓库、项目或来源本身给的内容）。必填：说不出来的不该开工单，只用来逼模型先想清楚，不存。 */
  uses?: string
  /** accept：涉及代码时所在的勾选仓库（路径）。 */
  repo?: string
  /** accept：同一件事的其他候选。 */
  also_trigger_ids?: string[]
  /** attach：已有工单。 */
  ticket_id?: string
  /** 挂到建议上的 attach：这条消息说明不用做了，直接结束这条建议。开了工的不认，由执行模型核实后自己交回。 */
  close?: boolean
}

export type RouteResult = {
  trigger_id: string
  kind: RouteDecision['kind']
  /** 拒收的原因；为空时已记下。 */
  refused?: string
  ticket_id?: string
}

/** 「我会这样做」最多几条、每条最长多少字。 */
export const STEPS_MAX = 3
export const STEP_CHARS = 80

/** 评估给的打算：去掉空白与重复，最多 {@link STEPS_MAX} 条，过长的截断。没有时为 null。 */
export const planSteps = (raw: unknown): string[] | null => shortList(raw, STEPS_MAX, STEP_CHARS)

/** 一条消息最多归几个工单（新开的与并入的合计，产品约束）。 */
export const TICKETS_PER_MESSAGE = 3

/** 模型给的执行先后；没给或认不出时为 undefined。 */
const priorityOf = (raw: unknown): TicketPriority | undefined => TICKET_PRIORITIES.find(item => item === raw)

/** 排队的工单先做哪个：先看执行先后，同级按先来后到。 */
export const byPriority = (a: Ticket, b: Ticket): number =>
  TICKET_PRIORITIES.indexOf(a.priority ?? 'normal') - TICKET_PRIORITIES.indexOf(b.priority ?? 'normal') || a.createdAt - b.createdAt

/** 存下的忽略理由最多多少字。 */
const REASON_CHARS = 300
/** 来源关掉时积压的消息没经过评估：理由如实写明。模型可见文本。 */
export const SOURCE_OFF = 'Not assessed: its source was turned off first.'
const MUTED = 'The user said not to follow this matter any more.'

export const newTicketId = (now: number) => `t${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`

/**
 * 记下主会话给的去向，逐项处理，一项被拒不影响其他项。只认这一批交给它的事件（`batch`）。
 * 一条消息里有几件事时可以有几项去向（开几个工单、并入已有的），合计最多 {@link TICKETS_PER_MESSAGE} 个；「忽略」不能和别的去向并存。
 * 被拒的那几项可以在同一批里重发：这一批里已经归了工单的事件还能再加，但不能重复开同名的工单，免得模型把整份去向又发一遍时开出两份。
 * 开新工单：只观察时记成建议，自动时排队。`repos`：工单能落到的本地仓库（给模型列出的那些），默认只有勾选的。
 */
export async function applyRoute(store: Store, settings: Settings, batch: ReadonlySet<string>, given: RouteDecision[], now: number, repos: readonly { path: string }[] = settings.repos): Promise<RouteResult[]> {
  const triggers = store.table('triggers'), tickets = store.table('tickets')
  const results: RouteResult[] = []
  // 不用做了的建议：等这次的去向都记下再结束，同一条消息可能还有别的事
  const closing = new Map<string, string>()
  // 模型拆分时会漏填 trigger_id：批里只有一条消息时就是它，否则按空的拒绝。结果里带 undefined 会让整次调用报错，模型看不出要改什么
  const only = batch.size === 1 ? [...batch][0]! : ''
  const decisions = given.map(item => ({ ...item, trigger_id: item.trigger_id || only }))
  // 批里的事件开始时都是 `evaluating`，所以 `routed` 的就是这一批里已经归了工单的
  const open = (id: string) => {
    const trigger = triggers.get(id)
    return trigger && batch.has(id) && (trigger.status === 'evaluating' || trigger.status === 'routed') ? trigger : undefined
  }
  const full = (trigger: Trigger) => ticketsOf(trigger).length >= TICKETS_PER_MESSAGE
  /** 这条消息还有别的去向（已经记下的，或这次调用里的）。 */
  const hasWork = (trigger: Trigger) => trigger.status === 'routed'
    || decisions.some(item => item.kind !== 'ignore' && (item.trigger_id === trigger.id || (item.kind === 'accept' && item.also_trigger_ids?.includes(trigger.id))))
  for (const decision of decisions) {
    const head = { trigger_id: decision.trigger_id, kind: decision.kind }
    const trigger = open(decision.trigger_id)
    if (!decision.trigger_id) { results.push({ ...head, refused: 'trigger_id is missing' }); continue }
    if (!trigger) { results.push({ ...head, refused: 'not a candidate of this batch, or already ignored' }); continue }
    // 评估这一批时用户关掉了它的来源（含关掉最后一个）：不再开工单、不再转进工单，直接作废
    if (!isFeedOn(settings, trigger.source) || !isFeedOn(state(store).settings, trigger.source)) {
      if (trigger.status === 'evaluating') await triggers.put(trigger.id, { ...trigger, status: 'discarded', reason: SOURCE_OFF })
      results.push({ ...head, refused: 'its source was turned off; it is dropped' })
      continue
    }
    const reason = decision.reason?.trim() || ''
    if (decision.kind === 'ignore') {
      if (hasWork(trigger)) { results.push({ ...head, refused: 'this message also has an accept or attach; ignore is only for a message with nothing to do' }); continue }
      await triggers.put(trigger.id, { ...trigger, status: 'ignored', ...reason ? { reason: reason.slice(0, REASON_CHARS) } : {} })
      results.push(head)
      continue
    }
    if (full(trigger)) { results.push({ ...head, refused: `one message goes to at most ${TICKETS_PER_MESSAGE} tickets` }); continue }
    if (decision.kind === 'attach') {
      const ticket = decision.ticket_id ? tickets.get(decision.ticket_id) : undefined
      if (!ticket || !isAttachable(ticket, now)) { results.push({ ...head, refused: 'ticket_id is not an open ticket' }); continue }
      if (ticketsOf(trigger).includes(ticket.id)) { results.push({ ...head, refused: 'this message is already in that ticket' }); continue }
      if (trigger.rejectedBy.includes(ticket.id)) { results.push({ ...head, refused: 'that ticket handed this message back; accept it or ignore it' }); continue }
      // 建议还没开工，用户只凭开场白与打算决定：挂进来的消息可能改变了它，要评估照着这条消息重写
      const summary = decision.summary?.trim()
      if (ticket.status === 'suggested' && !summary) { results.push({ ...head, refused: 'that ticket is a suggestion: also give summary and steps, rewritten to take this message into account' }); continue }
      await attach(store, trigger, ticket.id, now)
      const suggestion = ticket.status === 'suggested' && summary
      const steps = suggestion ? planSteps(decision.steps) : null, title = suggestion ? decision.title?.trim() : undefined, priority = priorityOf(decision.priority)
      if (suggestion || priority) {
        await tickets.update(ticket.id, current => ({ ...current, ...suggestion ? { judgment: suggestion } : {}, ...steps ? { steps } : {}, ...title ? { title } : {}, ...priority ? { priority } : {} }))
      }
      // 提过的提议只有要做的事本身变了才再说一次；还没提的说的时候自然是最新的
      if (title && title !== ticket.title && !decision.close) await tickets.update(ticket.id, current => ({ ...current, news: { at: now } }))
      if (suggestion && decision.close) closing.set(ticket.id, suggestion)
      results.push({ ...head, ticket_id: ticket.id })
      continue
    }
    // accept
    const title = decision.title?.trim()
    if (!title) { results.push({ ...head, refused: 'accept needs a title' }); continue }
    if (!decision.uses?.trim()) { results.push({ ...head, refused: 'accept needs uses: what on this computer the work is done with; if nothing, ignore it' }); continue }
    if (decision.repo && !repos.some(repo => repo.path === decision.repo)) { results.push({ ...head, refused: 'repo is not one of the listed repositories' }); continue }
    if (ticketsOf(trigger).some(id => tickets.get(id)?.title === title)) { results.push({ ...head, refused: 'this message already has a ticket with this title' }); continue }
    const members = [trigger, ...[...new Set(decision.also_trigger_ids ?? [])].filter(id => id !== trigger.id).map(open)
      .filter((item): item is Trigger => item !== undefined && !full(item) && isFeedOn(settings, item.source))]
    const repo = decision.repo ?? await repoOfThread(repos, trigger.thread)
    // 解析仓库会让出执行权，落单前再确认来源还开着
    if (!isFeedOn(state(store).settings, trigger.source)) {
      results.push({ ...head, refused: 'its source was turned off; it is dropped' })
      continue
    }
    const id = newTicketId(now)
    const ticket: Ticket = {
      id, title, status: settings.mode === 'auto' ? 'queued' : 'suggested', createdAt: now, updatedAt: now, activeAt: now, endedAt: null,
      ...settings.mode === 'auto' ? {} : { news: { at: now } }, triggerIds: members.map(member => member.id), threads: [...new Set(members.map(member => member.thread))],
      // 没给仓库时按 Git 事件的远程补上（主会话常漏填）；明确给了的以它为准
      judgment: decision.summary?.trim() || reason, steps: planSteps(decision.steps) ?? [], priority: priorityOf(decision.priority) ?? 'normal', repo,
      sessionId: null, worktree: null, reportedAt: null, inbox: [],
    }
    await tickets.put(id, ticket)
    for (const member of members) {
      await triggers.put(member.id, { ...member, status: 'routed', ticketIds: [...ticketsOf(member), id], ticketId: null })
    }
    results.push({ ...head, ticket_id: id })
  }
  for (const [id, reason] of closing) await retire(store, id, now, reason)
  return results
}
