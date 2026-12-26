/**
 * 回头看：用户切回应用时，在一个干净、不列出的会话里看一遍等着用户的工单与用户说过的话，最多挑三张，依次交给它们自己的会话接着推进
 * （`Executor.revisit`），并把学到的习惯记进账号记忆。提不提、隔多久再提由模型判断，下面几条只为控制用量。
 *
 * - 两次至少隔 4 小时；同一天里再看，要有新动静（{@link Revisitor.worthLooking}），否则不调模型。
 * - 同一张工单一天（本机时区）最多回去一次；连续两次回去都没有新进展就不再回去，直到它有了变化（用户说话、来了新消息）。
 * - 没有等着用户的工单、用户也没在工单里说过话时不调模型。
 * - 评估读的是不可信的事件，不能写记忆；这里能写，所以每次新开会话，只给工单的经过与用户的原话（起因的正文不给），工具只有挑工单与读写记忆。
 *   记忆只准写账号级：评估看不到各仓库自己的记忆，项目的习惯写明是哪个项目。
 * - 同时看用户自己有没有已经提交了解决办法（{@link Revisitor.settled}）：没执行的建议也看，也至少隔 4 小时，没有新提交时不调模型。
 * - 「回看」（`lookback`）是另一件事：补读最近 24 小时的来源。
 */
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from 'cordis'
import { createUserMessage, type SessionEvent } from '@ftai/plugin-sdk/host'
import { agentOptions, modelOf } from './models.ts'
import { COMMITS_PROMPT, commitsInput, revisitInput, revisitPrompt, type TicketStory } from './prompts.ts'
import { commitDiff, headMovedAt, newCommits, type LocalCommit } from './git.ts'
import { byPriority, isLive, retire } from './routing.ts'
import { patchState, state, type State, type Store } from './store.ts'
import { commitTools, revisitTool } from './tools.ts'
import type { Ticket } from './types.ts'
import { isRunning } from './feed-on.ts'

const TIMEOUT_MS = 120_000
/** 两次回头看至少隔多久、一次最多挑几张、连续几次没有新进展就不再回去。不给用户改。 */
const INTERVAL_MS = 4 * 3600_000
const PICK_LIMIT = 3
const QUIET_LIMIT = 2
/** 已结束的工单最多带几张、每张工单最多带几句往来、每句多少字（留一头一尾：助理问用户的话在末尾）。 */
const ENDED_LIMIT = 20
const LINES_LIMIT = 12
const LINE_CHARS = 400
/** 一次最多看几个新提交，一个提交的改动最多给模型多少字。 */
const COMMIT_LIMIT = 20
const DIFF_CHARS = 8000
const COMMIT_TOOLS = ['superagent_commit_read', 'superagent_solved']
const TOOLS = ['superagent_revisit', 'memory_read', 'memory_write']

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()

/** 能回头看的工单：在等用户、有会话。上一轮是被停下的（页面给「继续」）不算：那是用户停的，或已经自动续过。 */
export const canRevisit = (ticket: Ticket) =>
  (ticket.status === 'waiting' || ticket.status === 'ready' || ticket.status === 'blocked') && !!ticket.sessionId && !ticket.interrupted && !ticket.restored

/** 这次能挑的：今天还没回去过，也没有连着几次白跑。没有新进展的回访不动 `updatedAt`，所以晚于它的那几次就是白跑的次数。 */
export const dueRevisit = (ticket: Ticket, now: number) => canRevisit(ticket)
  && !(ticket.revisits ?? []).some(({ at }) => sameDay(at, now))
  && (ticket.revisits ?? []).filter(({ at, spoke }) => !spoke && at > ticket.updatedAt).length < QUIET_LIMIT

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
  /** 执行位置都占满了：这时不看，也不算看过，下次切回应用再看。 */
  full(): Promise<boolean>
  /** 工单变了：推给页面。 */
  changed(): void
}

export class Revisitor {
  private running = false
  private readonly stop = new AbortController()

  constructor(private readonly home: Context, private readonly store: Store, private readonly deps: RevisitorDeps, private readonly timeoutMs = TIMEOUT_MS) {}

  dispose(): void { this.stop.abort() }

  /** 用户切回应用时调用：先看新提交有没有解决开着的工单，再回头看。两件事各自 4 小时内看过的不再看；正在看、来源全关着、执行位置占满时什么也不做。 */
  async run(now = Date.now()): Promise<void> {
    const { revisitedAt, commitCheck } = state(this.store)
    const due = (at: number | null | undefined) => at == null || now - at >= INTERVAL_MS
    if (this.running || this.stop.signal.aborted || !isRunning(state(this.store)) || (!due(revisitedAt) && !due(commitCheck?.at))) return
    this.running = true
    try {
      if (await this.deps.full()) return
      // 一张一张来：回头看只占 1 个执行位置
      if (due(commitCheck?.at)) for (const { id, reason } of await this.settled(now)) if (!this.stop.signal.aborted) await this.deps.revisit(id, reason)
      if (due(revisitedAt)) for (const { id, reason } of await this.look(now)) if (!this.stop.signal.aborted) await this.deps.revisit(id, reason)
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

  /**
   * 值不值得开一次模型：第一次看，或当天头一次且有工单等着；否则要有新动静，即能挑的或已结束的工单在上次之后变过，
   * 或能挑的工单所在仓库的当前提交动过（`moved`；用户提交、拉取、切换分支，可能让修复不再适用）。
   */
  private worthLooking(due: Ticket[], ended: Ticket[], moved: ReadonlySet<string>, now: number): boolean {
    const last = state(this.store).revisitedAt
    return last === null || (due.length > 0 && !sameDay(last, now)) || moved.size > 0 || [...due, ...ended].some(ticket => ticket.updatedAt > last)
  }

  /** 这些工单所在的仓库里，当前提交在上次看过之后动过的。 */
  private async movedRepos(due: Ticket[]): Promise<Set<string>> {
    const last = state(this.store).revisitedAt
    if (last === null) return new Set()
    const repos = [...new Set(due.flatMap(ticket => ticket.repo ?? []))]
    const times = await Promise.all(repos.map(headMovedAt))
    return new Set(repos.filter((_, index) => times[index]! > last))
  }

  private async look(now: number): Promise<{ id: string; reason: string }[]> {
    const all = [...this.store.table('tickets').entries()].map(([, ticket]) => ticket)
    const due = all.filter(ticket => dueRevisit(ticket, now)).sort(byPriority)
    const moved = await this.movedRepos(due)
    if (!this.worthLooking(due, all.filter(ticket => !isLive(ticket)), moved, now)) return []
    const open = await Promise.all(due.map(async ticket => ({ ...await this.story(ticket), moved: !!ticket.repo && moved.has(ticket.repo) })))
    const ended = await Promise.all(all.filter(ticket => !isLive(ticket)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, ENDED_LIMIT).map(ticket => this.story(ticket)))
    if (!open.length && !ended.some(story => story.lines.some(line => line.who === 'user'))) return []
    const offered = new Set(open.map(story => story.ticket.id))
    const picked = new Map<string, string>()
    const finished = await this.ask(agentCtx => {
      agentCtx.tools.register(revisitTool((id, reason) => {
        if (!offered.has(id)) throw new Error('ticket_id is not one of the open tickets listed')
        if (!picked.has(id) && picked.size >= PICK_LIMIT) throw new Error(`at most ${PICK_LIMIT} tickets per look back`)
        picked.set(id, reason)
      }))
      agentCtx.tools.restrict({ allow: TOOLS })
      agentCtx.tools.guard(execution => execution.name === 'memory_write' && (execution.arguments as { scope?: string } | null)?.scope !== 'account'
        ? 'Use scope account here; name the project in the memory when it is about one project.' : undefined, { failClosed: true })
      agentCtx.systemPrompt.section({ name: 'superagent-revisit', order: 900, text: async () => revisitPrompt(await agentCtx.tools.get('memory_write') !== undefined) })
    }, revisitInput(open, ended, now), { revisitedAt: now })
    return finished ? due.flatMap(({ id }) => picked.has(id) ? [{ id, reason: picked.get(id)! }] : []) : []
  }

  /**
   * 用户自己提交了的：没有新提交时不调模型；有时交给一个轻量会话，先凭标题与文件名粗看，对得上的才读那个提交的改动。
   * 解决了的建议直接结束；开了工的返回给调用方，由它自己的会话核实那个提交后报完成。
   */
  private async settled(now: number): Promise<{ id: string; reason: string }[]> {
    const open = [...this.store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => ticket.repo && (ticket.status === 'suggested' || canRevisit(ticket)))
    const check = state(this.store).commitCheck
    const tips = { ...check?.tips }, found = new Map<string, { repo: string; commit: LocalCommit }>()
    for (const repo of new Set(open.map(ticket => ticket.repo!))) {
      const since = Math.min(...open.filter(ticket => ticket.repo === repo).map(ticket => ticket.createdAt))
      const result = await newCommits(repo, since, tips[repo] ?? [], COMMIT_LIMIT).catch((error: unknown) => { this.home.logger.warn(`superagent: read commits of ${repo} failed: ${String(error)}`); return null })
      if (!result) continue
      tips[repo] = result.tips
      for (const commit of result.commits) found.set(commit.hash, { repo, commit })
    }
    const commits = [...found.values()].sort((a, b) => b.commit.at - a.commit.at).slice(0, COMMIT_LIMIT)
    if (!commits.length) return []
    const repos = new Set(commits.map(item => item.repo)), offered = new Map(open.filter(ticket => repos.has(ticket.repo!)).map(ticket => [ticket.id, ticket]))
    const known = (hash: string) => {
      const item = commits.find(({ commit }) => hash.length >= 7 && commit.hash.startsWith(hash))
      if (!item) throw new Error('commit is not one of the commits listed')
      return item
    }
    const read = new Set<string>(), solved = new Map<string, { commit: LocalCommit; reason: string }>()
    const finished = await this.ask(agentCtx => {
      for (const tool of commitTools(async hash => {
        const { commit } = known(hash)
        if (!read.has(commit.hash) && read.size >= PICK_LIMIT) throw new Error(`at most ${PICK_LIMIT} commits`)
        read.add(commit.hash)
        return await commitDiff(commit.dir, commit.hash, DIFF_CHARS)
      }, (id, hash, reason) => {
        const ticket = offered.get(id), { repo, commit } = known(hash)
        if (!ticket || ticket.repo !== repo) throw new Error('ticket_id is not an open ticket of that repository')
        if (!read.has(commit.hash)) throw new Error('read the commit first')
        // 提交时间只到秒
        if (commit.at + 1000 <= ticket.createdAt) throw new Error('that commit is older than the ticket')
        if (!solved.has(id) && solved.size >= PICK_LIMIT) throw new Error(`at most ${PICK_LIMIT} tickets`)
        solved.set(id, { commit, reason })
      })) agentCtx.tools.register(tool)
      agentCtx.tools.restrict({ allow: COMMIT_TOOLS })
      agentCtx.systemPrompt.section({ name: 'superagent-commits', order: 900, text: () => COMMITS_PROMPT })
    }, commitsInput([...offered.values()], commits.map(item => item.commit)), { commitCheck: { at: now, tips: check?.tips ?? {} } })
    // 没看完的提交下次再看：这时才记下看到了哪里
    if (!finished) return []
    await patchState(this.store, { commitCheck: { at: now, tips } })
    const started: { id: string; reason: string }[] = []
    for (const [id, { commit, reason }] of solved) {
      if (offered.get(id)!.status === 'suggested') await retire(this.store, id, now, `${commit.hash.slice(0, 8)} ${commit.subject}: ${reason}`)
      else started.push({ id, reason: `commit ${commit.hash} in ${commit.dir}, which is not yours, seems to do this work already: ${reason} Check that commit first; if it does, report done with it as fixed_by.` })
    }
    this.deps.changed()
    return started
  }

  /** 开一个不列出的只读会话问一次，返回跑没跑完。`mark` 在会话建好、开始问之前写：起不来的不算看过。 */
  private async ask(setup: (agentCtx: Context) => void, text: string, mark: Partial<State>): Promise<boolean> {
    const options = agentOptions(await modelOf(this.home, state(this.store).settings.evalModel, 'assess'))
    const { agent, dispose } = await this.home.agents.create({ listed: false, ...options ? { agentOptions: options } : {}, setup })
    try {
      await this.home.permissionPresets.set(agent.id, 'read-only')
      await patchState(this.store, mark)
      await agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'superagent-revisit' } }))
      const timer = new AbortController()
      const signal = AbortSignal.any([timer.signal, this.stop.signal])
      const finished = await Promise.race([agent.whenIdle().then(() => true), sleep(this.timeoutMs, false, { signal }).catch(() => false)])
      timer.abort()
      if (!finished) await agent.cancel({ kind: 'hook', reason: 'superagent-timeout' }).catch(() => {})
      return finished
    } finally {
      await dispose().catch(() => {})
    }
  }
}
