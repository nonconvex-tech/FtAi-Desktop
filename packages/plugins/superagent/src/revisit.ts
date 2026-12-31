/**
 * 回头看：用户来过应用之后，在后台的一个干净、不列出的会话里看一遍 7 天内有过互动、等着用户的工单，最多挑三张，依次交给它们自己的会话接着推进
 * （`Executor.revisit`）。提不提、隔多久再提由模型判断，下面几条只为控制用量。核实出的变化由主对话告诉用户（`Desk.speak`）。
 *
 * - 两次至少隔 4 小时，上一次之后用户没来过就不再看；同一天里再看，要有新动静（{@link Revisitor.worthLooking}），否则不调模型。
 * - 同一张工单一天（本机时区）最多回去一次；连续两次回去都没有新进展就不再回去，直到它有了变化（用户说话、来了新消息）。
 * - 没有等着用户的工单时不调模型。执行位置占满、或有工单在排队时先让一让。来源全关时也看，与来源无关。
 * - 每次新开会话，只给工单的经过（起因的正文不给），工具只有挑工单与读主记忆。
 * - 每天（本机时区）最多一次，从用户说过话的工单里总结工作习惯（{@link Revisitor.learn}、`habits.ts`），用另一个干净的会话；上次之后用户没说过话、指令也没改时不调模型。来源全关时照样总结：用户还在用工单。
 * - 同时看用户自己有没有已经提交了解决办法（{@link Revisitor.settled}）：没执行的提议也看，也至少隔 4 小时，没有新提交时不调模型。
 * - 「回看」（`lookback`）是另一件事：补读最近 24 小时的来源。
 */
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from 'cordis'
import { createUserMessage, type SessionEvent } from '@ftai/plugin-sdk/host'
import { agentOptions, modelOf } from './models.ts'
import { COMMITS_PROMPT, commitsInput, habitsInput, habitsPrompt, memoryContext, relayNote, REQUEST_HEADING, revisitInput, REVISIT_PROMPT, type TicketStory } from './prompts.ts'
import { EVIDENCE_MIN, keepHabits } from './habits.ts'
import { commitDiff, headMovedAt, newCommits, type LocalCommit } from './git.ts'
import { ACTIVE_MS, byPriority, lastActive, retire } from './routing.ts'
import { patchState, state, type State, type Store } from './store.ts'
import { commitTools, habitsTool, revisitTool } from './tools.ts'
import type { Account } from './account.ts'
import { TICKET_PRIORITIES, type Ticket } from './types.ts'
import { isRunning } from './feed-on.ts'

const TIMEOUT_MS = 120_000
/** 两次回头看至少隔多久、一次最多挑几张、连续几次没有新进展就不再回去。不给用户改。 */
const INTERVAL_MS = 4 * 3600_000
const PICK_LIMIT = 3
const QUIET_LIMIT = 2
/** 没有可看的时隔多久再看有没有；等空位时多久看一次、最多等多久。 */
const IDLE_MS = 30 * 60_000
const ROOM_POLL_MS = 30_000
const ROOM_WAIT_MS = 2 * 60 * 60_000
/** 每张工单最多带几句往来、每句多少字（留一头一尾：助理问用户的话在末尾）。 */
const LINES_LIMIT = 12
const LINE_CHARS = 400
/** 账户切换的记录留多少条。 */
const SIGN_INS = 100
/** 总结习惯时最多带几张用户说过话的工单（产品约束），为此最多往前翻几张、每张带几句往来。 */
const HABIT_TICKETS = 20
const HABIT_SCAN = 60
const HABIT_LINES = 6
/** 一次最多看几个新提交，一个提交的改动最多给模型多少字。 */
const COMMIT_LIMIT = 20
const DIFF_CHARS = 8000
const COMMIT_TOOLS = ['superagent_commit_read', 'superagent_solved']
const TOOLS = ['superagent_revisit', 'memory_read']

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()

/** 能回头看的工单：在等用户、有会话、没有被放下（7 天内有互动）。上一轮是被停下的（页面给「继续」）不算：那是用户停的，或已经自动续过。 */
export const canRevisit = (ticket: Ticket, now: number) =>
  (ticket.status === 'waiting' || ticket.status === 'ready' || ticket.status === 'blocked') && !!ticket.sessionId && !ticket.interrupted && now - lastActive(ticket) <= ACTIVE_MS

/** 这次能挑的：今天还没回去过，也没有连着几次白跑。没有新进展的回访不算互动，所以晚于最后一次互动的那几次就是白跑的次数。 */
export const dueRevisit = (ticket: Ticket, now: number) => canRevisit(ticket, now)
  && !(ticket.revisits ?? []).some(({ at }) => sameDay(at, now))
  && (ticket.revisits ?? []).filter(({ at, spoke }) => !spoke && at > lastActive(ticket)).length < QUIET_LIMIT

export interface StoryLine {
  at: number
  who: 'you' | 'user'
  text: string
}

/** 用户引用界面内容时，消息里另有应用拼的 JSON 段：被引用的多是助理或别人的话，不算用户说的；用户对引用写的评论在 `comments` 里，要留下。 */
function ownWords(text: string): string {
  if (!text.startsWith('{"type":"user_')) return text
  try {
    const { comments } = JSON.parse(text) as { comments?: { comment?: string }[] }
    return (comments ?? []).map(item => item.comment ?? '').join(' ')
  } catch { return text }
}

/** 开工说明后面附的用户原话（在主对话里交代时说的）；助理补的背景（`relayNote`）不算。没附时为空。 */
function requested(content: unknown): unknown[] {
  const [brief, ...rest] = (Array.isArray(content) ? content : []) as { type?: string; text?: string }[]
  return brief?.text?.endsWith(REQUEST_HEADING) ? rest.filter(part => !part.text?.startsWith(relayNote(''))) : []
}

/** 会话里的往来：用户自己发的每一句（含交代这件事时说的），与助理每一轮最后的回复。插件发进去的说明、事件不算用户的话。 */
export function storyLines(events: readonly SessionEvent[], chars = LINE_CHARS): StoryLine[] {
  const lines: StoryLine[] = []
  let reply: StoryLine | null = null
  const flush = () => { if (reply) lines.push(reply); reply = null }
  const text = (content: unknown) => (Array.isArray(content) ? content : [])
    .map((part: { type?: string; text?: string }) => part.type === 'text' ? ownWords(part.text ?? '') : '').join(' ').replace(/\s+/g, ' ').trim()
  for (const event of events) {
    if (event.type === 'user/message') {
      const message = event.data as { source?: { kind?: string }; content?: unknown }
      const kind = message.source?.kind
      if (kind !== 'user' && kind !== 'superagent-ticket') continue
      flush()
      const said = text(kind === 'user' ? message.content : requested(message.content))
      if (said) lines.push({ at: event.time, who: 'user', text: said })
    } else if (event.type === 'assistant/message') {
      const said = text((event.data as { message?: { content?: unknown } }).message?.content)
      if (said) reply = { at: event.time, who: 'you', text: said }
    }
  }
  flush()
  return lines.slice(-LINES_LIMIT).map(line => line.text.length > chars ? { ...line, text: `${line.text.slice(0, chars / 2)}…${line.text.slice(-chars / 2)}` } : line)
}

export interface RevisitorDeps {
  /** 说明按当前账户取。 */
  account: Account
  /** 交给工单自己的会话接着推进。 */
  revisit(ticketId: string, reason: string): Promise<void>
  /** 处理中的工单占满了位置，或有工单在排队：这时不看，也不算看过，过会儿再看；看到一半时等有空位再接着核实。 */
  busy(): Promise<boolean>
  /** 工单变了：推给页面。 */
  changed(): void
}

export class Revisitor {
  private running = false
  /** 上一趟的时间：之后用户没再来过时，隔 {@link IDLE_MS} 才重新翻一遍记录。 */
  private triedAt = -Infinity
  /** 上一次翻过各工单的对话、不用总结习惯的时间：之后没有工单动过就不再翻。 */
  private scannedAt = 0
  /** 问过模型却没存成（超时、出错、记忆功能关着）时，到这一刻才再试。 */
  private learnAfter = 0
  private readonly stop = new AbortController()

  constructor(private readonly home: Context, private readonly store: Store, private readonly deps: RevisitorDeps, private readonly timeoutMs = TIMEOUT_MS) {}

  dispose(): void { this.stop.abort() }

  /**
   * 每分钟与用户切回应用时调用：先看新提交有没有解决开着的工单，再回头看，最后总结工作习惯。前两件各自 4 小时内看过、或看过之后用户没来过的不再看，总结一天最多一次；
   * 正在看、处理中的工单占满位置时什么也不做。
   */
  async run(now = Date.now()): Promise<void> {
    const slot = await this.signedIn(now).catch(() => null)
    const { revisitedAt, commitCheck, presentAt } = state(this.store)
    const due = (at: number | null | undefined) => at == null || (now - at >= INTERVAL_MS && presentAt !== null && presentAt > at)
    if (this.running || this.stop.signal.aborted || presentAt === null || (now - this.triedAt < IDLE_MS && presentAt <= this.triedAt) || (!due(revisitedAt) && !due(commitCheck?.at) && !this.mayLearn(slot, now))) return
    this.running = true
    try {
      if (await this.deps.busy()) return
      this.triedAt = now
      if (due(commitCheck?.at) && isRunning(state(this.store))) await this.goBack(await this.settled(now))
      if (due(revisitedAt)) await this.goBack(await this.look(now))
      if (this.mayLearn(slot, now)) await this.learn(slot, now)
    } catch (error) {
      // 会话起不来（如没登录、模型清单还在加载）：没记下时间，过会儿再试
      this.home.logger.warn(`superagent: revisit failed: ${String(error)}`)
    } finally {
      this.running = false
    }
  }

  /** 等到有空位；停用了或等太久了返回 false。 */
  private async room(): Promise<boolean> {
    for (let waited = 0; waited <= ROOM_WAIT_MS; waited += ROOM_POLL_MS) {
      if (this.stop.signal.aborted) return false
      if (!await this.deps.busy()) return true
      await sleep(ROOM_POLL_MS, undefined, { signal: this.stop.signal }).catch(() => {})
    }
    return false
  }

  private async story(ticket: Ticket): Promise<TicketStory> {
    const origin = ticket.triggerIds.map(id => this.store.table('triggers').get(id)).find(item => item !== undefined) ?? null
    // 会话被删了、读不出：只给记录里有的
    const lines = ticket.sessionId ? await this.home.sessionQuery.readSession(ticket.sessionId).then(log => storyLines(log.events), () => []) : []
    return { ticket, origin, lines }
  }

  /** 一张一张回去，只占 1 个执行位置。每核实完一张，排队的新工单先占位置（执行器收尾时排）；没空位就等。 */
  private async goBack(picks: { id: string; reason: string }[]): Promise<void> {
    for (const { id, reason } of picks) {
      if (!await this.room()) break
      await this.deps.revisit(id, reason)
    }
  }

  /**
   * 值不值得开一次模型：第一次看，或当天头一次且有工单等着；否则要有新动静，即能挑的工单在上次之后变过，
   * 或能挑的工单所在仓库的当前提交动过（`moved`；用户提交、拉取、切换分支，可能让修复不再适用）。
   */
  private worthLooking(due: Ticket[], moved: ReadonlySet<string>, now: number): boolean {
    const last = state(this.store).revisitedAt
    return due.length > 0 && (last === null || !sameDay(last, now) || moved.size > 0 || due.some(ticket => lastActive(ticket) > last))
  }

  /** 这些工单所在的仓库里，当前提交在上次看过之后动过的。 */
  private async movedRepos(due: Ticket[]): Promise<Set<string>> {
    const last = state(this.store).revisitedAt
    if (last === null) return new Set()
    const repos = [...new Set(due.flatMap(ticket => ticket.repo ?? []))]
    const times = await Promise.all(repos.map(headMovedAt))
    return new Set(repos.filter((_, index) => times[index]! > last))
  }

  /** 看一遍，返回挑中的（优先级高的在前，同级按模型挑的先后）；没有可看的时不调模型。 */
  private async look(now: number): Promise<{ id: string; reason: string }[]> {
    const due = [...this.store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => !ticket.deleted && dueRevisit(ticket, now)).sort(byPriority)
    const moved = await this.movedRepos(due)
    if (!this.worthLooking(due, moved, now)) return []
    const open = await Promise.all(due.map(async ticket => ({ ...await this.story(ticket), moved: !!ticket.repo && moved.has(ticket.repo) })))
    const offered = new Set(open.map(story => story.ticket.id))
    const picked = new Map<string, string>()
    const finished = await this.ask(agentCtx => {
      agentCtx.tools.register(revisitTool((id, reason) => {
        if (!offered.has(id)) throw new Error('ticket_id is not one of the open tickets listed')
        if (!picked.has(id) && picked.size >= PICK_LIMIT) throw new Error(`at most ${PICK_LIMIT} tickets per look back`)
        picked.set(id, reason)
      }))
      agentCtx.tools.restrict({ allow: TOOLS })
      agentCtx.systemPrompt.section({ name: 'superagent-revisit', order: 900, text: () => REVISIT_PROMPT })
      agentCtx.systemPrompt.context({ name: 'superagent-memory', order: 900, text: () => this.deps.account.context() })
    }, revisitInput(open, now), { revisitedAt: now })
    const rank = new Map(due.map(({ id, priority }) => [id, TICKET_PRIORITIES.indexOf(priority ?? 'normal')]))
    return finished ? [...picked].map(([id, reason]) => ({ id, reason })).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!) : []
  }

  /** 记下现在是哪个账户，返回它的槽。换账户时与每次 {@link run} 时调用。 */
  async signedIn(now = Date.now()): Promise<string> {
    const slot = await this.deps.account.slot()
    if (state(this.store).signIns?.at(-1)?.slot !== slot) {
      this.scannedAt = this.learnAfter = 0
      await patchState(this.store, ({ signIns = [] }) => signIns.at(-1)?.slot === slot ? {} : { signIns: [...signIns, { slot, at: signIns.length ? now : 0 }].slice(-SIGN_INS) })
    }
    return slot
  }

  /** 这个账户今天还没总结成，也不在等着重试。 */
  private mayLearn(slot: string | null, now: number): slot is string {
    const last = slot === null ? undefined : state(this.store).learned?.[slot]?.at
    return slot !== null && now >= this.learnAfter && (last === undefined || !sameDay(last, now))
  }

  /**
   * 从最近的工单里总结这个账户的用户喜欢怎么做事，存成了才算总结过。
   * 上次之后没说过新的（或说过话的工单不够 {@link EVIDENCE_MIN} 张）、已有的习惯也不用对照改过的指令时，不调模型。
   */
  private async learn(slot: string, now: number): Promise<void> {
    const { account } = this.deps, { learned, signIns = [] } = state(this.store), last = learned?.[slot]?.at ?? 0
    // 按 `slot` 读，不取当前账户的：检查途中可能换了账户。读不出时抛出、放弃这一次：对照不了，会留下与它冲突的
    const text = await account.memory.read(slot)
    const instructions = createHash('sha256').update(text).digest('hex')
    const before = await account.habits.read(slot), outdated = before.length > 0 && learned?.[slot]?.instructions !== instructions
    const tickets = [...this.store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => !ticket.deleted && ticket.sessionId)
    if (!outdated && !tickets.some(ticket => lastActive(ticket) > Math.max(last, this.scannedAt))) return
    const mine = (line: StoryLine) => line.who === 'user' && signIns.findLast(item => item.at <= line.at)?.slot === slot
    const stories: TicketStory[] = []
    for (const ticket of tickets.sort((a, b) => lastActive(b) - lastActive(a)).slice(0, HABIT_SCAN)) {
      if (stories.length === HABIT_TICKETS) break
      const story = await this.story(ticket), lines = story.lines.filter(line => line.who === 'you' || mine(line)).slice(-HABIT_LINES)
      if (lines.some(mine)) stories.push({ ...story, lines })
    }
    const fresh = stories.length >= EVIDENCE_MIN && stories.some(story => story.lines.some(line => mine(line) && line.at > last))
    if (!outdated && !fresh) { this.scannedAt = now; return }
    const offered = new Set(stories.map(story => story.ticket.id))
    let enabled = false, saved = false
    await this.ask(async agentCtx => {
      enabled = await agentCtx.tools.get('memory_read') !== undefined
      this.learnAfter = now + INTERVAL_MS
      agentCtx.tools.register(habitsTool(async entries => {
        const habits = keepHabits(entries, before, offered)
        await account.habits.write(slot, habits)
        saved = true
        return habits
      }))
      agentCtx.tools.restrict({ allow: ['superagent_habits'] })
      agentCtx.systemPrompt.section({ name: 'superagent-habits', order: 900, text: () => habitsPrompt(state(this.store).locale) })
      agentCtx.systemPrompt.context({ name: 'superagent-memory', order: 900, text: () => memoryContext(text) })
    }, habitsInput(before, stories.reverse()), {}, () => enabled)
    if (!saved) return
    this.learnAfter = 0
    await patchState(this.store, current => ({ learned: { ...current.learned, [slot]: { at: now, instructions } } }))
  }

  /**
   * 用户自己提交了的：没有新提交时不调模型；有时交给一个轻量会话，先凭标题与文件名粗看，对得上的才读那个提交的改动。
   * 解决了的提议直接收起；开了工的返回给调用方，由它自己的会话核实那个提交后报完成。
   */
  private async settled(now: number): Promise<{ id: string; reason: string }[]> {
    const open = [...this.store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => !ticket.deleted && ticket.repo && (ticket.status === 'suggested' || canRevisit(ticket, now)))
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

  /** 开一个不列出的只读会话问一次，返回跑没跑完。`mark` 在会话建好、开始问之前写：起不来的不算看过。`wanted` 为否时建好了也不问（要看会话里有哪些工具才知道）。 */
  private async ask(setup: (agentCtx: Context) => void | Promise<void>, text: string, mark: Partial<State>, wanted: () => boolean = () => true): Promise<boolean> {
    const options = agentOptions(await modelOf(this.home, state(this.store).settings.evalModel, 'assess'))
    const { agent, dispose } = await this.home.agents.create({ listed: false, ...options ? { agentOptions: options } : {}, setup })
    try {
      if (!wanted()) return false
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
