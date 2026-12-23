/**
 * 事件的去向（不调模型的部分）：本地准入、按规则直接转给已有工单、记录主会话给的去向。
 * 外部动作（开会话）不在这里：只改记录，由执行一侧按记录去做。
 */
import { repoOfThread } from './repos.ts'
import { isFeedOn } from './settings.ts'
import { patchState, state, type Store } from './store.ts'
import { shortList } from './tools.ts'
import type { EndedRecord, Settings, Ticket, TicketStatus, Trigger } from './types.ts'
import { isRunning } from './feed-on.ts'

/** 已结束：都归档会话，用户可以在页面上恢复（`Executor.restore`）。 */
export const ENDED: readonly TicketStatus[] = ['done', 'dropped', 'dismissed']
export const isLive = (ticket: Ticket) => !ENDED.includes(ticket.status)

/** 结束超过这么久的工单连同它的事件一起删掉（产品约定 7 天）。 */
export const ENDED_KEEP_MS = 7 * 24 * 60 * 60 * 1000

/**
 * 删掉结束超过 {@link ENDED_KEEP_MS} 的工单和归它的事件，返回删了几个。会话在结束时已归档，这里不动。
 * 来源的游标不变，删掉的事件不会被重新读进来。旧数据没有 `endedAt` 的按 `updatedAt` 算。
 */
export async function purgeEnded(store: Store, now: number): Promise<number> {
  const tickets = store.table('tickets'), triggers = store.table('triggers')
  const expired = [...tickets.entries()].filter(([, ticket]) => !isLive(ticket) && now - (ticket.endedAt ?? ticket.updatedAt) > ENDED_KEEP_MS)
  // 归它的事件除了开单时的 triggerIds，还有后来经 attach 转进来的（只记在事件的 ticketId 上，交付后不留在工单里）
  const ids = new Set(expired.map(([id]) => id))
  const owned = new Set([...expired.flatMap(([, ticket]) => ticket.triggerIds), ...[...triggers.entries()].filter(([, trigger]) => trigger.ticketId !== null && ids.has(trigger.ticketId)).map(([id]) => id)])
  // 删之前另存结束记录，给以后的评估与开工说明当前情；超过 RECORD_KEEP_MS 的记录一并删掉
  const records: EndedRecord[] = expired.map(([, ticket]) => endedRecord(ticket, triggers.get(ticket.triggerIds[0] ?? '')?.source ?? null))
  const stale = state(store).endedRecords.some(record => now - record.endedAt > RECORD_KEEP_MS)
  if (records.length || stale) {
    await patchState(store, current => ({ endedRecords: [...current.endedRecords.filter(record => now - record.endedAt <= RECORD_KEEP_MS && !ids.has(record.id)), ...records] }))
  }
  for (const trigger of owned) await triggers.delete(trigger)
  for (const id of ids) await tickets.delete(id)
  return expired.length
}

/** 结束记录保留多久（产品约定 90 天）。 */
export const RECORD_KEEP_MS = 90 * 24 * 60 * 60 * 1000
/** 前情最多附几件。 */
export const RECENT_ENDED_MAX = 5

function endedRecord(ticket: Ticket, source: string | null): EndedRecord {
  return {
    id: ticket.id, title: ticket.title, repo: ticket.repo, threads: ticket.threads, source,
    status: ticket.status as EndedRecord['status'], endedAt: ticket.endedAt ?? ticket.updatedAt, done: ticket.done ?? null,
  }
}

/**
 * 最近结束的相关工单（前情）：还在表里的已结束工单与结束记录合在一起，按 `match` 挑，90 天内、按结束时间从新到旧，最多 {@link RECENT_ENDED_MAX} 件。
 * 只给客观结果（标题、结束原因、时间、交回的 `done`），不让模型从中总结经验。
 */
export function recentEnded(store: Store, now: number, match: (record: EndedRecord) => boolean, exclude?: string): EndedRecord[] {
  const triggers = store.table('triggers')
  const ended = [...store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => !isLive(ticket))
    .map(ticket => endedRecord(ticket, triggers.get(ticket.triggerIds[0] ?? '')?.source ?? null))
  const known = new Set(ended.map(record => record.id))
  return [...ended, ...state(store).endedRecords.filter(record => !known.has(record.id))]
    .filter(record => record.id !== exclude && now - record.endedAt <= RECORD_KEEP_MS && match(record))
    .sort((a, b) => b.endedAt - a.endedAt).slice(0, RECENT_ENDED_MAX)
}

export function liveTickets(store: Store): Ticket[] {
  return [...store.table('tickets').entries()].map(([, ticket]) => ticket).filter(isLive)
}

/** 把事件转进工单：记到工单的待交付列表，由执行一侧交给会话。 */
export async function attach(store: Store, trigger: Trigger, ticketId: string, now: number): Promise<void> {
  await store.table('triggers').put(trigger.id, { ...trigger, status: 'routed', ticketId })
  await store.table('tickets').update(ticketId, ticket => ({
    ...ticket, updatedAt: now, inbox: [...ticket.inbox, trigger.id], threads: ticket.threads.includes(trigger.thread) ? ticket.threads : [...ticket.threads, trigger.thread],
  }))
}

/**
 * 待评估的事件过一遍不调模型的步骤，返回要交给主会话的一批（按时间先后）：
 * - 来源说线程就是任务（`threadIsTask`，如 GitLab 的同一 Issue 或 MR）的事件落在已开工工单的线程上时直接转过去；退回过它的工单不算。
 *   落在建议上的交给评估（由它挂回建议并重写），只有线程已结束（`ends`，如关闭或合并）时直接记为无需处理。
 * 这一步对全部待评估的事件都做；剩下的按线程分组，一批只交一个线程（最多 `limit` 个）：
 * 有高优先级事件的线程先评估，按其中最早一条高优先级事件的时间排；其余线程按最早一条事件的时间排。
 * 这样私聊、@我不会被群聊的积压挡住；主会话只有一个，一批一个线程，它看到的上下文也更清楚。
 * 不设每日上限：主会话一次只跑一批、积压的并进下一批，调用次数随时间而不随消息条数增长。
 * 来源已在设置里关掉的待评估事件（关之前读进来的）先记为无需处理：关掉的来源不再评估、不再转进工单，重新打开也不补评这些旧事件。
 */
export async function admit(store: Store, now: number, limit = Infinity): Promise<Trigger[]> {
  const triggers = store.table('triggers')
  const { settings } = state(store)
  if (!isRunning(state(store))) return []
  const pending: Trigger[] = []
  for (const [, trigger] of triggers.entries()) {
    if (trigger.status !== 'pending') continue
    if (isFeedOn(settings, trigger.source)) pending.push(trigger)
    else await triggers.put(trigger.id, { ...trigger, status: 'ignored' })
  }
  pending.sort((a, b) => a.at - b.at)
  const tickets = liveTickets(store)
  // 线程 → 候选（按时间先后，pending 已排序）
  const threads = new Map<string, Trigger[]>()
  for (const trigger of pending) {
    if (!isRunning(state(store))) return []
    const owner = trigger.threadIsTask ? tickets.find(ticket => ticket.threads.includes(trigger.thread) && !trigger.rejectedBy.includes(ticket.id)) : undefined
    // 落在建议上的后续消息先交给评估：评估把它挂回这条建议时一并重写开场白与打算（`applyRoute`）。
    // 线程已结束（Issue / MR 关闭或合并）的除外：建议还没开会话，没有模型能去核实，原来的请求已经结束，直接记为无需处理（不发通知）
    if (owner && (owner.status !== 'suggested' || trigger.ends)) {
      await attach(store, trigger, owner.id, now)
      // 开了会话的工单由执行模型核实后自己交回。升级前存下、没有这两个字段的事件交给评估
      if (owner.status === 'suggested') {
        await store.table('tickets').update(owner.id, ticket => ({ ...ticket, status: 'dropped', updatedAt: now, endedAt: now }))
        tickets.splice(tickets.indexOf(owner), 1)
      }
      continue
    }
    threads.set(trigger.thread, [...(threads.get(trigger.thread) ?? []), trigger])
  }
  // 排序键：[没有高优先级, 时间]，高优先级线程用最早一条高优先级事件的时间
  const key = (items: Trigger[]): [number, number] => {
    const high = items.find(item => item.priority === 'high')
    return high ? [0, high.at] : [1, items[0]!.at]
  }
  const [picked] = [...threads.values()].sort((a, b) => {
    const [ka, kb] = [key(a), key(b)]
    return ka[0] - kb[0] || ka[1] - kb[1]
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
  /** accept：工单标题。 */
  title?: string
  /** accept：在本机靠什么做（列出的仓库、项目或来源本身给的内容）。必填：说不出来的不该开工单，只用来逼模型先想清楚，不存。 */
  uses?: string
  /** accept：涉及代码时所在的勾选仓库（路径）。 */
  repo?: string
  /** accept：同一件事的其他候选。 */
  also_trigger_ids?: string[]
  /** attach：已有工单。 */
  ticket_id?: string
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

const newTicketId = (now: number) => `t${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`

/**
 * 记下主会话给的去向，逐项处理，一项被拒不影响其他项。只认这一批交给它的事件（`batch`）。
 * 开新工单：只观察时记成建议，自动时排队。`repos`：工单能落到的本地仓库（给模型列出的那些），默认只有勾选的。
 */
export async function applyRoute(store: Store, settings: Settings, batch: ReadonlySet<string>, decisions: RouteDecision[], now: number, repos: readonly { path: string }[] = settings.repos): Promise<RouteResult[]> {
  const triggers = store.table('triggers'), tickets = store.table('tickets')
  const results: RouteResult[] = []
  // 这一次调用里已经有去向的事件：一条消息最多开一个工单
  const decided = new Set<string>()
  const open = (id: string) => {
    const trigger = triggers.get(id)
    return trigger && batch.has(id) && trigger.status === 'evaluating' && !decided.has(id) ? trigger : undefined
  }
  for (const decision of decisions) {
    const head = { trigger_id: decision.trigger_id, kind: decision.kind }
    const trigger = open(decision.trigger_id)
    if (!trigger) { results.push({ ...head, refused: 'not a candidate of this batch, or already decided' }); continue }
    // 来源全关（暂停）与单独关闭来源不同：保留未决事件，重新开启后再评估。
    if (!isRunning({ settings, knownFeeds: state(store).knownFeeds }) || !isRunning(state(store))) {
      results.push({ ...head, refused: 'paused' })
      continue
    }
    // 评估这一批时用户关掉了它的来源：不再开工单、不再转进工单，直接记为忽略
    if (!isFeedOn(settings, trigger.source)) {
      await triggers.put(trigger.id, { ...trigger, status: 'ignored' })
      decided.add(trigger.id)
      results.push({ ...head, refused: 'its source was turned off; it is ignored' })
      continue
    }
    const reason = decision.reason?.trim() || ''
    if (decision.kind === 'ignore') {
      await triggers.put(trigger.id, { ...trigger, status: 'ignored' })
      decided.add(trigger.id)
      results.push(head)
      continue
    }
    if (decision.kind === 'attach') {
      const ticket = decision.ticket_id ? tickets.get(decision.ticket_id) : undefined
      if (!ticket || !isLive(ticket)) { results.push({ ...head, refused: 'ticket_id is not an open ticket' }); continue }
      if (trigger.rejectedBy.includes(ticket.id)) { results.push({ ...head, refused: 'that ticket handed this message back; accept it or ignore it' }); continue }
      // 建议还没开工，用户只凭开场白与打算决定：挂进来的消息可能改变了它，要评估照着这条消息重写
      const summary = decision.summary?.trim()
      if (ticket.status === 'suggested' && !summary) { results.push({ ...head, refused: 'that ticket is a suggestion: also give summary and steps, rewritten to take this message into account' }); continue }
      await attach(store, trigger, ticket.id, now)
      if (ticket.status === 'suggested' && summary) {
        const steps = planSteps(decision.steps)
        await tickets.update(ticket.id, current => ({ ...current, judgment: summary, ...steps ? { steps } : {} }))
      }
      decided.add(trigger.id)
      results.push({ ...head, ticket_id: ticket.id })
      continue
    }
    // accept
    const title = decision.title?.trim()
    if (!title) { results.push({ ...head, refused: 'accept needs a title' }); continue }
    if (!decision.uses?.trim()) { results.push({ ...head, refused: 'accept needs uses: what on this computer the work is done with; if nothing, ignore it' }); continue }
    if (decision.repo && !repos.some(repo => repo.path === decision.repo)) { results.push({ ...head, refused: 'repo is not one of the listed repositories' }); continue }
    const members = [trigger, ...(decision.also_trigger_ids ?? []).filter(id => id !== trigger.id).map(open).filter((item): item is Trigger => item !== undefined)]
    const repo = decision.repo ?? await repoOfThread(repos, trigger.thread)
    // 解析仓库会让出执行权，落单前再确认还开着来源。
    if (!isRunning(state(store))) {
      results.push({ ...head, refused: 'paused' })
      continue
    }
    const id = newTicketId(now)
    const ticket: Ticket = {
      id, title, status: settings.mode === 'auto' ? 'queued' : 'suggested', createdAt: now, updatedAt: now, endedAt: null,
      triggerIds: members.map(member => member.id), threads: [...new Set(members.map(member => member.thread))],
      // 没给仓库时按 Git 事件的远程补上（主会话常漏填）；明确给了的以它为准
      judgment: decision.summary?.trim() || reason, steps: planSteps(decision.steps) ?? [], repo,
      sessionId: null, worktree: null, reportedAt: null, inbox: [],
    }
    await tickets.put(id, ticket)
    for (const member of members) {
      await triggers.put(member.id, { ...member, status: 'routed', ticketId: id })
      decided.add(member.id)
    }
    results.push({ ...head, ticket_id: id })
  }
  return results
}
