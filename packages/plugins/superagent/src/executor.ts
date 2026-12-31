/**
 * 执行：每个工单一个普通会话（侧栏里照常排、行上带主动助理的图标），在本地 worktree 里干活，「替我审批」预设。推送与写托管平台只在用户本人发起的轮次放行，读关着的来源（来源声明的工具）一律拒绝，都由关口判断。
 *
 * - 工单就是一段对话，没有结束：停下之后用户回复、有新消息就接着做。同时最多 {@link CONCURRENCY} 张，共用位置，先做用户亲自交代的，再做已有工单的后续消息，
 *   最后是助理自己发现的新事情；都不打断在做的。用户自己进会话对话不经这里，不排队、不占位置。
 * - 先写记录再执行：worktree 与会话 id 建好就记进工单；重启后续上还在互动的工单的会话（重新挂上工具），没开始的照常排队。
 * - 一轮结束而工单还在「进行中」（没有交回结果）时记为受阻，等用户。用户在会话里自己发消息时同样跟着会话的运行与空闲改状态（`agent/status`）。
 * - 用户交代的工单（`byUser`）不看模式与来源开关：来源全关时也照常开工、接着跑。
 * - 收起：收进「已处理」、或 7 天没有互动的，放手并归档会话，从应用左侧栏拿走（`rest`）；3 天没有互动的拆掉 worktree（`TicketBranches`）。
 *   用户再打开、再回复或有新消息时取消归档、重建 worktree（`wake`）。
 * - 用户在侧栏删掉工单的会话就是删掉这个工单；移除项目或来源也会删掉它的工单（`destroy`）。本机的确认框里提示过的连没合并的改动一起删；
 *   没提示过的（从别的设备上删、插件停用时删）分支留着，还在的会话只归档。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import type { Context } from 'cordis'
import { createUserMessage, type OwnedAgent, type SessionEvent, type ToolDefinition, type UserContent } from '@ftai/plugin-sdk/host'
import type {} from '@ftai/plugin-sdk-internal/host'
import { followupInput, REBUILT_NOTE, REQUEST_HEADING, RESUME_INPUT, revisitTicketInput, ticketBrief, workerPrompt, type SourceHint } from './prompts.ts'
import { agentOptions as toOptions, modelOf } from './models.ts'
import { ACTIVE_MS, byPriority, deleteTicket, handedBack, HANDLED, isHandled, lastActive, newTicketId, relatedTickets, siblingTickets, ticketsOf } from './routing.ts'
import type { HostClient } from './sources/hosting.ts'
import { TicketBranches, WORKTREE_KEEP_MS } from './branches.ts'
import { patchState, state, type Store } from './store.ts'
import { addSubmoduleWorktrees, currentBranch, hasBranch, landedAt, moveToBranch, switchBase, type SubmoduleSetup } from './git.ts'
import { retryDelay } from './eval.ts'
import { canRevisit, storyLines } from './revisit.ts'
import { DESK_TOOLS, doneItems, gitReadTool, handbackTool, readScopeGuard, replyOptions, quotesUser, reportTool, shortLine, SUBTITLE_CHARS, sourceOffGuard, switchBaseTool, ticketGuard, userTurn, type ReportInput } from './tools.ts'
import { PROGRESS_MAX, type Ticket, type TicketStatus, type Trigger } from './types.ts'
import { isRunning } from './feed-on.ts'

/** 工单会话的权限预设：「替我审批」，审批请求交给审查者，后台运行时不停下来等人。 */
export const TICKET_PRESET = 'guardian'

export interface ExecutorDeps {
  /** 整份说明与工作习惯（`Account.workContext`）。 */
  memory(agentCtx: Context): Promise<string>
  /** 读写说明的工具。 */
  memoryTools(): ToolDefinition[]
  /** 记忆目录：工单不能直接动里面的文件。 */
  memoryRoot: string
  git(host: string): Promise<HostClient | null>
  /** 开着的来源怎么读上下文。 */
  hints(): SourceHint[]
  /** 用户应用里的仓库与不是仓库的项目（路径 → 名字）：没有仓库的工单只在这些里面找。 */
  repos(): Promise<Map<string, string>>
  projects(): Promise<Map<string, string>>
  /** 宿主的数据目录：工单会话不能读里面的对话与插件数据。 */
  appData: string
  /** 关着的来源声明的工具（→ 来源的名字）：调用时拒绝。 */
  blockedTools(): ReadonlyMap<string, string>
  /** 退回的事件要重新评估。 */
  reassess(): void
  changed(): void
}

const REPORT_STATUS: Record<ReportInput['state'], TicketStatus> = {
  ready: 'ready',
  question: 'waiting',
  blocked: 'blocked',
  dropped: 'dropped',
  done: 'done',
}
/** 同时处理几张工单（产品约束），不给用户改。 */
export const CONCURRENCY = 4
/** 停下、等用户的几种。 */
const NEEDS_ME: readonly TicketStatus[] = ['waiting', 'ready', 'blocked']
/** 启动时续不上工单会话时最多试几次，每次隔多久。 */
export const MAX_RESUME_ATTEMPTS = 5
const RETRY_MS = 60_000
/** 用户在本机确认删除对话之后多久之内收到的删除算这一次的；删除没成的确认不能一直有效。 */
const CONFIRMED_MS = 10 * 60_000
/** 模型改标题时最多多少字。 */
const TITLE_CHARS = 60

/**
 * 启动时发现上次退出时还在跑的工单：记为中断。没自动续过、有会话、开着来源时自动续一次（不记汇报时间）；
 * 否则交给用户（记汇报时间，按卡住了处理），页面给「继续」。
 */
export function interruptedOnStart(ticket: Ticket, active: boolean, now: number): { auto: boolean; patch: Partial<Ticket> } {
  const auto = !ticket.autoResumed && !!ticket.sessionId && active
  return { auto, patch: { status: 'blocked', interrupted: true, ...auto ? { autoResumed: true } : { reportedAt: now, subtitle: null, news: { at: now } } } }
}

/** 一个来源都没开时不接受执行类操作（建议转执行、继续）；`ticketAction` 据此给界面稳定的 `reason`。 */
export class Paused extends Error {
  constructor() { super('paused') }
}

/** 工单的 worktree 不在了、也没能重建（如仓库被移走、分支正在别处检出着）。 */
class WorktreeFailed extends Error {
  constructor(error: unknown) { super(`could not rebuild the worktree: ${error instanceof Error ? error.message : String(error)}`) }
}

/**
 * 升级时把旧工单转成「一段对话」：状态照旧，副标题用原来的短句，互动时间按当时的算，都当作已经告诉过用户，不补发消息。
 */
export function migrated(ticket: Ticket, now: number): Ticket {
  const { log, done } = ticket
  return {
    ...ticket, activeAt: lastActive(ticket), subtitle: log?.text ?? done?.at(-1) ?? null, news: null, toldAt: now,
    // 恢复过的工单原来在用户的项目目录里干活，现在和别的一样有自己的 worktree
    ...ticket.reportedAt && done?.length ? { progress: [{ at: ticket.reportedAt, text: log?.text ?? done.at(-1)! }] } : {},
  }
}

/** 会话最后一轮是用户自己停下的：不当成卡住去提醒他。 */
export function stoppedByUser(events: readonly SessionEvent[]): boolean {
  const end = events.findLast(event => event.type === 'turn/end')
  const reason = (end?.data as { reason?: { kind?: string; reason?: { kind?: string } } } | undefined)?.reason
  return reason?.kind === 'aborted' && reason.reason?.kind === 'user'
}

/** 会话最后一轮是正常说完的，没有出错或停下。 */
const completed = (events: readonly SessionEvent[]): boolean =>
  (events.findLast(event => event.type === 'turn/end')?.data as { reason?: { kind?: string } } | undefined)?.reason?.kind === 'completed'

/** 待办清单里正在做的那一条；不是写清单的调用时为 undefined，清单里没有在做的为 null。 */
export function currentStep(event: SessionEvent): string | null | undefined {
  if (event.type !== 'tool/call') return undefined
  const { name, arguments: raw } = event.data as { name?: string; arguments?: string }
  if (name !== 'todo_write') return undefined
  try {
    const { todos } = JSON.parse(raw ?? '') as { todos?: { content?: string; status?: string }[] }
    return shortLine(todos?.find(todo => todo.status === 'in_progress')?.content, SUBTITLE_CHARS)
  } catch { return undefined }
}

export class Executor {
  /** 工单 → 持有的会话。还在互动的工单一直持有，用户进会话对话时工具也在。 */
  private readonly agents = new Map<string, Promise<OwnedAgent>>()
  /** 正在放手会话的工单：放完才能再续上同一个会话。 */
  private readonly closing = new Map<string, Promise<void>>()
  /** 正在由这里驱动一轮的工单。 */
  private readonly active = new Set<string>()
  /** `active` 里正在回头看的那张：期间用户照样能点回复选项，排在这一轮后面。 */
  private revisiting: string | null = null
  /** 用户正开着的工单（页面小窗或侧栏里的对话）：它的进展他自己看得到，不在主对话里重复；会话不归档。 */
  private viewed: string | null = null
  /** 处理中的工单此刻在做的一步；只在内存里。 */
  private readonly steps = new Map<string, string>()
  /** 会话建不起来（排队的新工单）、续不上（启动时）或后续事件送不进去、等一会儿再试的工单，与对应的计时器。 */
  private readonly delayed = new Map<string, ReturnType<typeof setTimeout>>()
  /** 说明或后续事件连续几次没送进会话，送到了清零：据此拉长重试间隔。 */
  private readonly undelivered = new Map<string, number>()
  /** 执行器正驱动时被删掉的工单，值是要不要留一行结果：那一轮退出时再删。 */
  private readonly removing = new Map<string, boolean>()
  /** 用户在本机的确认框里见过说明、确认要删的会话，值是确认的时间。 */
  private readonly confirmed = new Map<string, number>()
  private disposed = false
  /** 会话的运行与空闲按到来的先后处理。 */
  private statusChain: Promise<void> = Promise.resolve()
  /** 正在重建 worktree 的工单：同一步里并发的几个工具调用只建一次，各工单互不相干。 */
  private readonly rebuilding = new Map<string, Promise<void>>()
  /** worktree 没能重建的工单：不再交付后续事件（每次都会失败），等用户回复时再试；重启后重新检查。 */
  private readonly stalled = new Set<string>()
  /** 用户在会话里开口之前的状态：这一轮只答了问题、没交回状态时放回去。 */
  private readonly before = new Map<string, Pick<Ticket, 'status' | 'options'>>()

  /** worktree 与分支的清理和重建。 */
  readonly branches: TicketBranches

  constructor(private readonly home: Context, private readonly store: Store, private readonly deps: ExecutorDeps, private readonly limit = CONCURRENCY) {
    this.branches = new TicketBranches(store, message => { home.logger.warn(message) })
    // 用户自己在工单会话里发消息：执行器没在驱动它，会话的运行与空闲就是这一轮的开始与结束
    home.on('agent/status', ({ agent, status }) => {
      this.statusChain = this.statusChain.then(() => this.onStatus(agent.id, status)).catch((error: unknown) => home.logger.warn(`superagent: follow session status failed: ${String(error)}`))
    })
    home.on('session/deleted', ids => { void this.forgetSessions(ids).catch((error: unknown) => home.logger.warn(`superagent: delete tickets of deleted sessions failed: ${String(error)}`)) })
  }

  private get tickets() { return this.store.table('tickets') }

  private async update(id: string, patch: Partial<Ticket> | ((ticket: Ticket) => Partial<Ticket> | null)): Promise<Ticket> {
    const now = Date.now()
    const next = await this.tickets.update(id, ticket => {
      const fields = typeof patch === 'function' ? patch(ticket) : patch
      if (!fields) return ticket
      // 收起、重新做起来时记下或清掉时间
      const handled = fields.status === undefined ? {} : isHandled({ status: fields.status }) ? isHandled(ticket) ? {} : { endedAt: now } : { endedAt: null }
      const next = { ...ticket, ...handled, ...fields, updatedAt: now }
      // 用户正开着它：进展他看得到，当作已经告诉过
      return next.news && this.viewed === id ? { ...next, news: null, toldAt: next.news.at } : next
    })
    this.deps.changed()
    return next
  }

  /** 执行位置都占满了，或有工单在排队：回头看先让一让。 */
  get busy(): boolean { return this.active.size >= this.limit || this.waiting().length > 0 }

  /** 这张工单没有在说话：它最近一轮的回复已经写完。 */
  async settled(id: string): Promise<boolean> {
    if (this.active.has(id)) return false
    const owned = await this.agents.get(id)?.catch(() => undefined)
    return !owned || await owned.agent.status !== 'running'
  }

  /** 此刻在做的一步，给副标题。 */
  step(id: string): string | null { return this.tickets.get(id)?.status === 'running' ? this.steps.get(id) ?? null : null }

  /** 这张工单此刻能不能自己跑：来源全关等于暂停，用户亲自交代的除外。 */
  private allowed(id: string): boolean { return this.tickets.get(id)?.byUser === true || isRunning(state(this.store)) }

  /** 等着开始的工单，按先后：用户亲自交代的，已有工单的后续消息，助理自己发现的（按 `byPriority`）。还没同意的提议不算。 */
  private waiting(): Ticket[] {
    const rank = (ticket: Ticket) => ticket.byUser ? 0 : ticket.status === 'queued' ? 2 : 1
    return [...this.tickets.entries()].map(([, ticket]) => ticket).filter(ticket => !ticket.deleted && !this.active.has(ticket.id) && !this.delayed.has(ticket.id) && this.allowed(ticket.id)
      && (ticket.status === 'queued' ? !ticket.sessionId || ticket.awaitingBrief
        // 用户自己正在里面对话时等这一轮说完
        : ticket.inbox.length > 0 && !!ticket.sessionId && ticket.status !== 'suggested' && ticket.status !== 'dismissed' && ticket.status !== 'running' && !this.stalled.has(ticket.id)))
      .sort((a, b) => rank(a) - rank(b) || byPriority(a, b))
  }

  /** 按记录排下一批。 */
  pump(): void {
    if (this.disposed) return
    for (const ticket of this.waiting()) {
      if (this.active.size >= this.limit) return
      this.run(ticket.id)
    }
  }

  private run(id: string): void {
    this.active.add(id)
    void this.turn(id).catch(async (error: unknown) => {
      this.home.logger.warn(`superagent: ticket ${id} failed: ${String(error)}`)
      const status = this.tickets.get(id)?.status
      if (error instanceof WorktreeFailed) await this.stall(id)
      else if (status === 'running' || status === 'queued') await this.block(id)
    }).finally(async () => {
      await this.finish(id)
      // 回复写完了：可以在主对话里说它的进展了
      this.deps.changed()
    })
  }

  /** 没交回结果就停了：记为卡住，提醒用户；用户自己停下的不提醒。 */
  private async block(id: string, patch: Partial<Ticket> = {}, quiet = false): Promise<void> {
    const at = Date.now()
    await this.update(id, { status: 'blocked', reportedAt: at, activeAt: at, subtitle: null, ...quiet ? {} : { news: { at } }, ...patch })
  }

  /**
   * 说明或后续事件没能送进会话（会话打不开）：工单状态不动、消息留着，隔一会儿再试，间隔逐渐拉长。
   * 已经送进去、模型没跑成的（断网、没登录、额度用完）不走这里：由宿主自带的重试处理，仍不成的进卡住了。
   * 不能立刻重来（`pump` 会马上再挑中它，空转），也不改成等用户：用户做不了什么。
   */
  private defer(id: string, error: unknown): void {
    if (this.disposed || !this.wanted(id)) return
    const count = (this.undelivered.get(id) ?? 0) + 1
    this.undelivered.set(id, count)
    this.home.logger.warn(`superagent: ticket ${id} could not reach its session (attempt ${String(count)}), retry later: ${String(error)}`)
    clearTimeout(this.delayed.get(id))
    this.delayed.set(id, setTimeout(() => { this.delayed.delete(id); this.pump() }, retryDelay(count)))
  }

  /** 还要不要自己接着做：用户说了不用管、工单被删掉时停下。 */
  private wanted(id: string): boolean {
    const ticket = this.tickets.get(id)
    return !!ticket && !ticket.deleted && ticket.status !== 'dismissed'
  }

  /** 驱动一轮：没开始的先建 worktree 与会话、发工单说明；开过工的交付待交付的事件。每次等待之后都查一下用户是不是说了不用管。 */
  private async turn(id: string): Promise<void> {
    let ticket = this.tickets.get(id)
    if (!ticket || !this.wanted(id)) return
    const triggers = this.store.table('triggers')
    let text: string
    if (ticket.status === 'queued') {
      // 建 worktree 失败也照样建会话（在用户的仓库目录里），请模型说明原因并报卡住了：待我处理的工单都有会话可看
      let worktreeError: string | null = null
      if (ticket.repo && !ticket.worktree) {
        try {
          const worktree = await this.home.ftaiWorktrees.create(ticket.repo, `superagent/${ticket.id}`)
          ticket = await this.update(id, { worktree: { path: worktree.path, branch: worktree.branch, base: worktree.baseBranch, head: worktree.headCommit } })
        } catch (error) {
          worktreeError = error instanceof Error ? error.message : String(error)
          this.home.logger.warn(`superagent: worktree for ticket ${id} failed: ${worktreeError}`)
        }
        if (!this.wanted(id)) return
      }
      // 子模块每次发说明前都对一遍（已挂好的跳过）：建好 worktree 后建会话失败、下一轮重来时照样挂上
      let submodules: SubmoduleSetup[] = []
      if (ticket.repo && ticket.worktree) {
        submodules = await addSubmoduleWorktrees(ticket.repo, ticket.worktree.path, ticket.worktree.branch).catch((error: unknown) => {
          this.home.logger.warn(`superagent: submodule worktrees for ticket ${id} failed: ${String(error)}`)
          return []
        })
        if (!this.wanted(id)) return
      }
      const events = [...ticket.triggerIds, ...ticket.inbox].map(item => triggers.get(item)).filter((item): item is Trigger => item !== undefined)
      // 起点先用默认分支，用户这份仓库在哪个分支一并告诉模型，由它看完事情决定要不要换（superagent_switch_base）
      // 前情：同一仓库或同一线程的旧工单
      const { repo, threads } = ticket
      const related = relatedTickets(this.store, Date.now(), record => (!!repo && record.repo === repo) || record.threads.some(thread => threads.includes(thread)), new Set([id]))
      text = ticketBrief(ticket, events, {
        userBranch: repo ? await currentBranch(repo) : null, worktreeError, submodules, related, siblings: siblingTickets(this.store, id, events.map(event => event.id)),
        places: repo ? null : { repos: await this.deps.repos(), projects: await this.deps.projects() },
      })
    } else {
      const events = ticket.inbox.map(item => triggers.get(item)).filter((item): item is Trigger => item !== undefined)
      if (!events.length) {
        // 清理已不存在于 triggers 表的悬空 id，避免 pump -> run -> finally -> pump 无限空转
        const missing = ticket.inbox
        await this.update(id, current => ({ inbox: current.inbox.filter(item => !missing.includes(item)) }))
        return
      }
      text = followupInput(events, siblingTickets(this.store, id, events.map(event => event.id)))
    }
    if (this.disposed || !this.allowed(id) || !this.wanted(id)) return
    const delivered = ticket.inbox
    let owned: OwnedAgent
    try {
      owned = await this.wake(ticket)
    } catch (error) {
      if (error instanceof WorktreeFailed) throw error
      this.defer(id, error)
      return
    }
    // 建会话或切目录期间暂停：保留队列与待交付消息，再开启时复用已经建好的会话。
    if (this.disposed || !this.allowed(id) || !this.wanted(id)) return
    const before = ticket.status, { done } = ticket
    // 准备期间用户可能又在主对话里补充了几句：与改状态在同一次写里取走，之后再说的直接进会话，不会漏也不会重
    let request: UserContent[] = []
    ticket = await this.update(id, current => {
      if (!this.wanted(id)) return {}
      request = current.request ?? []
      return { status: 'running', activeAt: Date.now(), awaitingBrief: false, inbox: current.inbox.filter(item => !delivered.includes(item)),
        // 收起的原因已经写进开工说明，不留着当这一轮的处理结果
        ...before === 'queued' ? { done: null } : {}, ...current.request ? { request: [] } : {} }
    })
    if (ticket.status !== 'running') return
    const putBack = () => this.update(id, current => current.status === 'running' ? { status: before, awaitingBrief: before === 'queued', done, inbox: [...delivered, ...current.inbox], ...request.length ? { request: [...request, ...current.request ?? []] } : {} } : {})
    if (this.disposed || !this.allowed(id)) {
      await putBack()
      return
    }
    const content: UserContent[] = request.length ? [{ type: 'text', text: `${text}\n\n${REQUEST_HEADING}` }, ...request] : [{ type: 'text', text }]
    try {
      await owned.agent.followup(createUserMessage({ content, source: { kind: 'superagent-ticket' } }))
    } catch (error) {
      await putBack()
      this.defer(id, error)
      return
    }
    this.undelivered.delete(id)
    await owned.agent.whenIdle()
    // 一轮结束还在「进行中」：没有交回结果，交给用户
    if (this.tickets.get(id)?.status === 'running') {
      await this.block(id, { interrupted: true }, stoppedByUser(await owned.agent.session.readEvents()))
    }
  }

  /**
   * 用户自己在工单会话里对话：会话开始运行而执行器没在驱动它、工单停着时改成进行中（收进「已处理」的、说过不用管的也是，回复一句就接着做）；回到空闲时还在进行中（这一轮没交回状态）
   * 记为卡住了，同执行器一轮结束的规则；正常说完的多半只是答了问题，放回开口前的状态。执行器驱动的轮次由 `turn` 自己改状态。
   * 一轮马上失败时「运行」与「空闲」几乎同时到：依次处理（`statusChain`），否则「空闲」会读到旧状态，工单就一直停在进行中。
   */
  private async onStatus(sessionId: string, status: 'idle' | 'running'): Promise<void> {
    const entry = [...this.tickets.entries()].find(([, ticket]) => ticket.sessionId === sessionId)
    if (!entry || this.active.has(entry[0])) return
    const id = entry[0]
    if (entry[1].deleted) return
    if (status === 'running') {
      const { status: was, options = null } = this.tickets.get(id)!
      if (NEEDS_ME.includes(was) || isHandled({ status: was })) this.before.set(id, { status: was, options })
      await this.update(id, current => current.status !== 'running' && current.sessionId && !current.awaitingBrief
        ? { status: 'running', activeAt: Date.now(), interrupted: false, options: null, news: null } : null)
      // 归档着的会话被别处直接接着用了：把工具挂上，这一轮才交得回结果
      if (!this.agents.has(id)) void this.session(this.tickets.get(id)!).catch((error: unknown) => this.home.logger.warn(`superagent: attach to ticket ${id} failed: ${String(error)}`))
      return
    }
    this.steps.delete(id)
    if (this.tickets.get(id)?.status === 'running') {
      const owned = await this.agents.get(id)?.catch(() => undefined)
      const events = owned ? await owned.agent.session.readEvents() : []
      const stopped = stoppedByUser(events), before = completed(events) ? this.before.get(id) : undefined
      // 读记录的这会儿可能又跑起来了，或结果刚交回来
      if (owned && await owned.agent.status === 'running') return
      if (this.tickets.get(id)?.status === 'running') await (before ? this.update(id, before) : this.block(id, { interrupted: true }, stopped))
    }
    this.before.delete(id)
    await this.rest(id)
    // 用户说话期间转来的消息
    this.pump()
    this.deps.changed()
  }

  /**
   * 持有工单的会话：没有时新建（记下会话 id、设预设），有时续上；都重新挂上工具。
   * 不在这里换到 worktree：重建失败时会话照样持有（关口与交回结果的工具留着），由 `wake` 报出来。
   */
  private session(ticket: Ticket): Promise<OwnedAgent> {
    let pending = this.agents.get(ticket.id)
    if (!pending) {
      const closing = this.closing.get(ticket.id)
      pending = closing ? closing.then(() => this.open(ticket)) : this.open(ticket)
      this.agents.set(ticket.id, pending)
      pending.catch(() => { if (this.agents.get(ticket.id) === pending) this.agents.delete(ticket.id) })
    }
    return pending
  }

  /** 要在工单的会话里说话了：取消归档、持有会话，并保证它在自己的 worktree 里。 */
  private async wake(ticket: Ticket): Promise<OwnedAgent> {
    if (ticket.sessionId) await this.home.workspaceRegistry.unarchiveSession(ticket.sessionId).catch((error: unknown) => this.home.logger.warn(`superagent: unarchive ticket ${ticket.id} failed: ${String(error)}`))
    const owned = await this.session(ticket)
    await this.enterWorktree(ticket, owned)
    return owned
  }

  private async open(ticket: Ticket): Promise<OwnedAgent> {
    const id = ticket.id
    const setup = (agentCtx: Context) => {
      agentCtx.tools.register(reportTool(input => this.report(id, input)))
      for (const tool of this.deps.memoryTools()) agentCtx.tools.register(tool)
      // 管别的工单的工具是给主对话和普通对话用的：这里只做这一件事，读的又是不可信的消息
      agentCtx.tools.restrict({ deny: [...DESK_TOOLS] })
      agentCtx.tools.register(handbackTool((triggerId, reason) => this.handback(id, triggerId, reason)))
      agentCtx.tools.register(gitReadTool(this.deps.git))
      // 没有仓库的工单没有 worktree，也就没有起点可换
      if (ticket.worktree) agentCtx.tools.register(switchBaseTool(base => this.switchBase(id, base)))
      // 先拦关着的来源的工具：它们多由别的插件全局注册、不受工单会话限制，按调用时的开关判断，用户中途关掉也立刻生效
      agentCtx.tools.guard(async execution => await this.missingWorktree(id, execution.name) ?? sourceOffGuard(this.deps.blockedTools(), execution.name) ?? await ticketGuard(execution.arguments, execution.name, this.deps.memoryRoot, () => this.mayPublish(id)) ?? readScopeGuard(execution.arguments, execution.name, this.deps.appData, homedir()), { failClosed: true })
      agentCtx.systemPrompt.section({ name: 'superagent-ticket', order: 900, text: () => workerPrompt(this.deps.hints()) })
      agentCtx.systemPrompt.context({ name: 'superagent-memory', order: 900, text: () => this.deps.memory(agentCtx) })
      agentCtx.on('session/event', (_session, event) => {
        const step = currentStep(event)
        if (step === undefined) return
        if (step) this.steps.set(id, step)
        else this.steps.delete(id)
        this.deps.changed()
      })
    }
    if (ticket.sessionId) {
      // 续上不传模型：会话建好后模型归它自己管（用户在输入框里换的一直有效），设置页的执行模型只定新会话的初始模型
      return this.home.agents.resume({ resumeSessionId: ticket.sessionId, setup })
    }
    // 仓库是用户应用里某个项目（或在其中）时，会话建在那个项目里，侧栏归到它下面；再换到工单的 worktree 干活，项目归属不变。
    // 没有对应项目的照旧只给目录，会话在「对话」里
    const agentOptions = toOptions(await modelOf(this.home, state(this.store).settings.execModel, 'execute'))
    const workspace = ticket.repo ? await this.home.workspaceRegistry.resolveByPath(ticket.repo).catch(() => null) : null
    const where = workspace ? { workspaceId: workspace.id } : ticket.worktree?.path ?? ticket.repo ? { meta: { cwd: ticket.worktree?.path ?? ticket.repo! } } : {}
    const owned = await this.home.agents.create({ title: ticket.title, ...where, ...agentOptions ? { agentOptions } : {}, setup })
    await this.update(id, { sessionId: owned.agent.id, awaitingBrief: true })
    await this.home.permissionPresets.set(owned.agent.id, TICKET_PRESET).catch((error: unknown) => this.home.logger.warn(`superagent: ticket preset failed: ${String(error)}`))
    return owned
  }

  /** 这一轮是用户本人引起的时，用户说的话；不是时为 null。 */
  private async userTurn(id: string): Promise<string[] | null> {
    const owned = await this.agents.get(id)
    return owned ? userTurn(await owned.agent.session.readEvents()) : null
  }

  private async askedByUser(id: string): Promise<boolean> { return await this.userTurn(id) !== null }

  /** 推送与写托管平台要用户本人这一轮要求；放行时记下时间（不动 `updatedAt`），代发的评论不会再被当成用户说的话读回来。 */
  private async mayPublish(id: string): Promise<boolean> {
    const asked = await this.askedByUser(id)
    if (asked && this.tickets.get(id)) await this.tickets.update(id, ticket => ({ ...ticket, publishedAt: Date.now() }))
    return asked
  }

  /**
   * 把会话的目录对到工单的 worktree（建在项目里的会话起点是项目目录；每次要说话时都再对一次，用户可能换过），已经拆掉的先重建。
   * 重建不成时抛 {@link WorktreeFailed}：不让会话退回用户自己的仓库目录里干活。
   */
  private async enterWorktree(ticket: Ticket, owned: OwnedAgent): Promise<void> {
    if (!ticket.repo) return
    let worktree = ticket.worktree
    let rebuilt: 'present' | 'restored' | 'fresh'
    try {
      if (worktree) rebuilt = await this.branches.ensure(ticket)
      else {
        // 旧版本结束时把 worktree 的记录也清了；没开成工的（建 worktree 失败）同样在这里补
        const made = await this.recreate(ticket)
        worktree = made.worktree
        rebuilt = made.kept ? 'restored' : 'fresh'
        await this.update(ticket.id, { worktree })
      }
      if (rebuilt !== 'present') await addSubmoduleWorktrees(ticket.repo, worktree.path, worktree.branch)
    } catch (error) {
      throw new WorktreeFailed(error)
    }
    this.stalled.delete(ticket.id)
    await this.home.workingDirectory.set(owned.agent.id, worktree.path)
    if (rebuilt === 'fresh' && !ticket.awaitingBrief) await owned.agent.inject(createUserMessage({ content: [{ type: 'text', text: REBUILT_NOTE }], source: { kind: 'superagent-ticket' } }))
  }

  /**
   * worktree 不在时把会话的目录换回用户的仓库。宿主不让会话停在拆掉的 worktree 里：用户一说话这一轮就直接报错，走不到 {@link missingWorktree} 的重建。
   * 旧版本结束时拆了 worktree、连记录也清了的同样在这里换回。已经在仓库里时宿主什么也不记。
   */
  private async leaveWorktree({ id, repo, sessionId, worktree }: Ticket): Promise<void> {
    if (!repo || !sessionId || (worktree && existsSync(worktree.path))) return
    await this.home.workingDirectory.set(sessionId, repo).catch((error: unknown) => this.home.logger.warn(`superagent: move ticket ${id} out of its removed worktree failed: ${String(error)}`))
  }

  /**
   * worktree 拆掉之后用户直接在它的对话里说话：第一次用工具时先重建好，请模型重来一次；没重建前会话在用户自己的仓库目录里（{@link leaveWorktree}），不许动手。
   * 只管停过的工单：正由这里驱动的已经由 {@link wake} 准备好。
   */
  private async missingWorktree(id: string, toolName: string): Promise<string | undefined> {
    const ticket = this.tickets.get(id)
    if (!ticket?.repo || (ticket.worktree ? existsSync(ticket.worktree.path) : this.active.has(id)) || toolName.startsWith('superagent_')) return undefined
    const owned = await this.agents.get(id)
    if (!owned) return undefined
    try {
      const rebuilding = this.rebuilding.get(id) ?? this.enterWorktree(ticket, owned).finally(() => { this.rebuilding.delete(id) })
      this.rebuilding.set(id, rebuilding)
      await rebuilding
      return 'This ticket\'s worktree had been cleaned up and was just set up again; you are in it now. Nothing was run: repeat the call.'
    } catch (error) {
      return `${error instanceof Error ? error.message : String(error)}. Do not work in the user's own checkout: explain the cause in your reply and report blocked.`
    }
  }

  /** 给没有 worktree 记录的旧工单建一个，用它原来的分支名；分支还在就接着用。 */
  private async recreate(ticket: Ticket): Promise<{ worktree: NonNullable<Ticket['worktree']>; kept: boolean }> {
    const branch = `superagent/${ticket.id}`, repo = ticket.repo!
    const kept = await hasBranch(repo, branch)
    const made = await this.home.ftaiWorktrees.create(repo, kept ? `${branch}-new` : branch)
    if (kept) await moveToBranch(repo, made.path, branch, made.branch)
    await this.branches.reuse(ticket.id)
    return { worktree: { path: made.path, branch, base: made.baseBranch, head: made.headCommit }, kept }
  }

  /** worktree 没能重建：记为卡住，后续事件留着不交付（`stalled`），用户回复时再试。 */
  private async stall(id: string): Promise<void> {
    if (!this.wanted(id)) return
    this.stalled.add(id)
    await this.block(id)
  }

  /** 换工单分支的起点：只在开工前（没有改动、没有新提交），记下新的起点与提交。 */
  private async switchBase(id: string, base: string): Promise<{ base: string; head: string }> {
    const ticket = this.tickets.get(id)
    if (!ticket || !this.wanted(id)) throw new Error('The user said not to follow this ticket any more; do not continue it.')
    if (!ticket.worktree) throw new Error('This ticket has no worktree.')
    const switched = await switchBase(ticket.worktree, base)
    await this.update(id, current => ({ worktree: current.worktree && { ...current.worktree, ...switched } }))
    return switched
  }

  /** 解决这件事的提交是不是真的合进去了：比起因新，而且在工单自己的分支以外的分支上。提交时间只到秒。 */
  private async fixLanded(ticket: Ticket, commit: unknown): Promise<boolean> {
    if (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(commit)) return false
    const triggers = this.store.table('triggers')
    const since = Math.min(...ticket.triggerIds.map(trigger => triggers.get(trigger)?.at ?? ticket.createdAt), ticket.createdAt)
    const at = await landedAt(ticket.repo!, commit, ticket.worktree?.branch)
    return at !== null && at >= Math.floor(since / 1000) * 1000
  }

  private async report(id: string, input: ReportInput): Promise<void> {
    const ticket = this.tickets.get(id)
    if (!ticket || !this.wanted(id)) throw new Error('The user said not to follow this ticket any more; do not continue it.')
    if (input.moved_on && !input.subtitle?.trim()) throw new Error('Not recorded: moved_on is true, so subtitle is needed. Call superagent_report again with the same values and a subtitle.')
    const at = Date.now(), asked = await this.userTurn(id)
    // 不再跟进只认用户本人这一轮说的，别人的消息或模型自己判断的不算
    const status = input.state === 'dropped' && input.muted && asked ? 'dismissed' : REPORT_STATUS[input.state]
    // 有仓库的事项，自己判断完成时要给出解决它的提交，由这里核对：只靠提示词时，流水线日志读不到、本机测试通过，模型就会报完成。用户本人这一轮说了完成的照办，要引出原话：只看是不是用户发起的，随便问一句进展也会放过
    if (status === 'done' && ticket.repo && !quotesUser(input.user_said, asked) && !await this.fixLanded(ticket, input.fixed_by)) {
      throw new Error('Not recorded: done needs fixed_by, a commit newer than the event this ticket came from and on a branch other than this ticket\'s, or user_said, the user\'s exact words in the message you are answering that say it is finished. Checks that pass on this computer do not show that the problem is gone where it was seen. Without either, call superagent_report again with state ready and options for the user, not dropped, and say in your reply what you checked, what you could not read and what the user can check.')
    }
    // 转来的消息没带来变化：状态照记，不算新进展。没给选项时沿用上一次的，用户还没选
    const unchanged = input.unchanged === true && !asked && !!ticket.reportedAt
    // 选项只给还要用户处理的状态；收起了的不留
    const options = NEEDS_ME.includes(status) ? replyOptions(input.options) ?? (unchanged ? ticket.options ?? null : null) : null
    // 「处理结果」每次交回都换成这一次的；没给的不清掉上一次的（追问的回合常只答问题）
    const done = doneItems(input.done)
    // 只答疑的回合不换副标题；还没有副标题时照收，免得列表里空着
    const subtitle = input.moved_on === false && ticket.progress?.length ? null : shortLine(input.subtitle, SUBTITLE_CHARS)
    // 要做的事变了：事项与会话一起换标题。会话标题用户改过时宿主不换；换不成不影响交回状态
    const title = shortLine(input.title, TITLE_CHARS)
    if (title && title !== ticket.title && ticket.sessionId) {
      await this.home.sessionLog.retitle(ticket.sessionId, ticket.title, title).catch((error: unknown) => this.home.logger.warn(`superagent: retitle ticket ${id} failed: ${String(error)}`))
    }
    await this.update(id, current => ({
      status, reportedAt: at, interrupted: false, autoResumed: false, options, ...done ? { done } : {}, ...title ? { title } : {},
      ...unchanged ? {} : {
        // 没给副标题就是没推进（只答了问题）：沿用原来的，不记进度；收起的不沿用，免得还写着等用户处理，改由界面按状态写
        activeAt: at, subtitle: subtitle ?? (isHandled({ status }) ? null : current.subtitle ?? null),
        ...subtitle && subtitle !== current.progress?.at(-1)?.text ? { progress: [...current.progress ?? [], { at, text: subtitle }].slice(-PROGRESS_MAX) } : {},
        // 查完发现不用处理、又没跟用户提过的，直接收起，不说；用户说不用管了的更不用再说。用户交代的事总要有回音
        news: status === 'dismissed' || (isHandled({ status }) && current.toldAt === undefined && !current.byUser) ? null : { at },
      },
    }))
  }

  /** 退回一个转来的事件：重新评估，不再转给这个工单。 */
  private async handback(id: string, triggerId: string, reason: string): Promise<boolean> {
    const triggers = this.store.table('triggers')
    const trigger = triggers.get(triggerId)
    const ticket = this.tickets.get(id)
    // 工单自己的起因不能退回，只能退回转来的
    if (!trigger || !ticketsOf(trigger).includes(id) || !ticket || ticket.triggerIds.includes(triggerId)) return false
    const returned = handedBack(trigger, id, reason)
    await triggers.put(triggerId, returned)
    await this.update(id, current => ({ inbox: current.inbox.filter(item => item !== triggerId) }))
    if (returned.status === 'pending') this.deps.reassess()
    return true
  }

  /** 启动时：升级旧记录，删完上次没删完的，续上还在互动的工单的会话（重新挂上工具），让用户进会话时能照常交回结果。 */
  async resumeAll(): Promise<void> {
    await this.migrate()
    // 旧版本的「失败」「已停止」并进「卡住了」。旧版本「继续」排着队的、有会话的同样交给用户
    for (const [id, ticket] of [...this.tickets.entries()]) {
      if ((ticket.status as string) === 'failed' || (ticket.status as string) === 'stopped') await this.update(id, { status: 'blocked' })
      else if (ticket.status === 'queued' && ticket.sessionId && !ticket.awaitingBrief) await this.update(id, { status: 'blocked' })
    }
    // 会话在插件没跑的时候被删掉的：听不到事件，在这里补上。说明还没发过的会话可能只是没落盘，重新建一个
    for (const [id, ticket] of [...this.tickets.entries()]) {
      if (ticket.deleted) { await this.destroy(id, true); continue }
      if (!ticket.sessionId || !await this.sessionGone(ticket.sessionId)) continue
      if (ticket.awaitingBrief) await this.update(id, { sessionId: null })
      // 当时插件没在跑，确认框里没有说明
      else await this.destroy(id, true, true)
    }
    for (const [id, ticket] of [...this.tickets.entries()]) {
      if (ticket.sessionId && !this.resting(ticket, Date.now())) await this.reattach(id)
      // 上次退出时正在跑的：中断的那一轮续不上，记为中断。没自动续过、开着来源时发一条继续消息自动续一次；
      // 续过的再中断（如一跑就让应用退出）不再自动续，免得每次启动都重来，交给用户点「继续」
      if (ticket.status === 'running' && !this.active.has(id)) {
        const { auto, patch } = interruptedOnStart(ticket, this.allowed(id), Date.now())
        await this.update(id, patch)
        if (auto) void this.autoResume(id)
      }
    }
    this.pump()
  }

  /** 第一次用上「工单就是一段对话」的版本：转换旧工单一次，有旧工单时在主对话里说明一次。清理期限从这一刻算起。 */
  private async migrate(): Promise<void> {
    if (state(this.store).migratedAt !== undefined) return
    const now = Date.now()
    const old = [...this.tickets.entries()].filter(([, ticket]) => !ticket.deleted)
    for (const [id, ticket] of old) await this.tickets.update(id, () => migrated(ticket, now))
    // 只数右侧「活动」里列着的，免得说的件数与看到的对不上
    const waiting = old.filter(([, ticket]) => (ticket.status === 'suggested' || NEEDS_ME.includes(ticket.status)) && now - lastActive(ticket) <= ACTIVE_MS).length
    await patchState(this.store, { migratedAt: now, ...old.length ? { notice: { waiting } } : {} })
    this.deps.changed()
  }

  /** 会话可以从左侧栏拿走了：停着，收进了「已处理」或太久没有互动，用户也没开着它。 */
  private resting(ticket: Ticket, now: number): boolean {
    return !ticket.deleted && this.viewed !== ticket.id && !this.active.has(ticket.id) && !this.delayed.has(ticket.id) && !this.delayed.has(`resume:${ticket.id}`)
      && !['suggested', 'queued', 'running'].includes(ticket.status) && (isHandled(ticket) || now - lastActive(ticket) > ACTIVE_MS)
  }

  /** 该收起的放手会话并归档。对话都留着，在「活动」里照样能打开。 */
  private async rest(id: string): Promise<void> {
    const ticket = this.tickets.get(id)
    if (this.disposed || !ticket?.sessionId || !this.resting(ticket, Date.now())) return
    await this.release(id)
    // 放手的这会儿用户可能又打开了它、或来了新消息
    const latest = this.tickets.get(id)
    if (!this.disposed && latest && this.resting(latest, Date.now()) && !this.agents.has(id)) {
      await this.home.workspaceRegistry.archiveSession(ticket.sessionId, { stopActivity: true }).catch((error: unknown) => this.home.logger.warn(`superagent: archive ticket ${id} failed: ${String(error)}`))
    }
  }

  /** 放手会话；放完之前不会再续上同一个。 */
  private async release(id: string): Promise<void> {
    const owned = this.agents.get(id)
    if (!owned) return this.closing.get(id)
    this.agents.delete(id)
    const pending = owned.then(agent => agent.dispose(), () => {}).catch(() => {}).then(() => { if (this.closing.get(id) === pending) this.closing.delete(id) })
    this.closing.set(id, pending)
    await pending
  }

  /** 定时收拾：太久没有互动的归档，拆掉几天没动的 worktree，复查留着的分支。升级前的旧工单从升级那一刻算起。 */
  async tidy(now = Date.now()): Promise<void> {
    const since = state(this.store).migratedAt ?? now
    const archived = new Set(await this.home.workspaceRegistry.archivedSessionIds())
    for (const [id, ticket] of [...this.tickets.entries()]) {
      if (this.disposed) return
      if (ticket.sessionId && (this.agents.has(id) || !archived.has(ticket.sessionId))) await this.rest(id)
      const latest = this.tickets.get(id)
      const at = Math.max(lastActive(ticket), since)
      if (latest && !latest.deleted && latest.worktree && latest.status !== 'running' && latest.status !== 'queued' && !this.active.has(id) && this.viewed !== id && now - at >= WORKTREE_KEEP_MS && existsSync(latest.worktree.path)) {
        await this.branches.cleanup(latest)
        await this.leaveWorktree(latest)
      }
    }
    await this.branches.sweep(now)
  }

  /**
   * 用户打开了一张工单的对话（`null` 是离开了）：取消归档、挂上工具，输入框才能用；它的进展不再另外说。离开后该归档的再归档。
   */
  async view(id: string | null): Promise<void> {
    const left = this.viewed
    if (left === id) return
    this.viewed = id
    if (left) void this.rest(left).catch(() => {})
    const ticket = id ? this.tickets.get(id) : undefined
    if (!id || !ticket || ticket.deleted) return
    if (ticket.news) await this.update(id, {})
    if (!ticket.sessionId) return
    await this.home.workspaceRegistry.unarchiveSession(ticket.sessionId).catch((error: unknown) => this.home.logger.warn(`superagent: unarchive ticket ${id} failed: ${String(error)}`))
    try {
      await this.session(ticket)
      await this.leaveWorktree(ticket)
    } catch (error) {
      this.home.logger.warn(`superagent: open ticket ${id} failed: ${String(error)}`)
    }
  }

  /**
   * 续上还在互动的工单的会话、挂上工具。续不上（如启动时模型清单还在加载，宿主报 provider 不可用）隔一会儿再试，直到续上：
   * 否则用户进这个会话对话时没有交回结果的工具，要等下次重启。最多试 `MAX_RESUME_ATTEMPTS` 次（约 5 分钟），之后只记日志不再试，
   * 免得会话已不在（被删）时一直重试；之后有后续事件交付或下次启动时还会再续。worktree 不在了的这时不重建，等要说话时再说。
   */
  private async reattach(id: string, attempt = 1): Promise<void> {
    const ticket = this.tickets.get(id)
    if (this.disposed || !ticket?.sessionId || !this.wanted(id)) return
    try {
      await this.session(ticket)
      await this.leaveWorktree(ticket)
      // 等着续上的期间转来的后续事件
      this.pump()
    } catch (error) {
      const giveUp = attempt >= MAX_RESUME_ATTEMPTS
      this.home.logger.warn(`superagent: resume ticket ${id} failed (attempt ${String(attempt)}), ${giveUp ? 'giving up until next start' : 'retry later'}: ${String(error)}`)
      if (this.disposed || giveUp) return
      clearTimeout(this.delayed.get(id))
      this.delayed.set(id, setTimeout(() => { this.delayed.delete(id); void this.reattach(id, attempt + 1) }, RETRY_MS))
    }
  }

  /**
   * 启动时的自动续：同 `reattach`，续不上（模型清单还在加载）隔 `RETRY_MS` 再试，最多 `MAX_RESUME_ATTEMPTS` 次，
   * 免得唯一的一次自动续白白用掉。工单已不在等续（用户先点了继续、说了不用管、来源全关了）时不再试；
   * 试完还续不上的，补上 `reportedAt` 提醒用户，同没自动续的中断。计时器用单独的键，不和 `reattach` 的互相清掉。
   */
  private async autoResume(id: string, attempt = 1): Promise<void> {
    const key = `resume:${id}`
    try {
      await this.resume(id)
    } catch (error) {
      const ticket = this.tickets.get(id)
      const waiting = !this.disposed && this.allowed(id) && !!ticket && NEEDS_ME.includes(ticket.status) && !!ticket.interrupted && !this.active.has(id) && !this.stalled.has(id)
      if (!waiting) return
      const giveUp = attempt >= MAX_RESUME_ATTEMPTS
      this.home.logger.warn(`superagent: auto resume ticket ${id} failed (attempt ${String(attempt)}), ${giveUp ? 'leaving it to the user' : 'retry later'}: ${String(error)}`)
      if (giveUp) {
        await this.block(id)
        return
      }
      clearTimeout(this.delayed.get(key))
      this.delayed.set(key, setTimeout(() => { this.delayed.delete(key); void this.autoResume(id, attempt + 1) }, RETRY_MS))
    }
  }

  /** 会话确定不在了（被删掉）；读不出来的不算。 */
  private async sessionGone(sessionId: string): Promise<boolean> {
    return this.home.sessionQuery.readTitle(sessionId).then(() => false, (error: unknown) => (error as { code?: unknown } | null)?.code === 'session/not-found')
  }

  /** 用户在本机的确认框里见过说明，马上要删这些会话。 */
  confirmDeletion(sessionIds: readonly string[]): void {
    for (const id of sessionIds) this.confirmed.set(id, Date.now())
  }

  /** 会话被删掉了：归它们的工单一并删掉。没在本机确认过的（如从别的设备上删的）留着没合并的分支。 */
  async forgetSessions(sessionIds: readonly string[]): Promise<void> {
    const now = Date.now()
    const told = new Set(sessionIds.filter(id => now - (this.confirmed.get(id) ?? -Infinity) <= CONFIRMED_MS))
    for (const id of sessionIds) this.confirmed.delete(id)
    for (const [id, ticket] of [...this.tickets.entries()]) {
      if (ticket.sessionId && !ticket.deleted && sessionIds.includes(ticket.sessionId)) await this.destroy(id, true, !told.has(ticket.sessionId))
    }
    this.pump()
  }

  /**
   * 删掉工单：先停下正在跑的，再删会话、worktree 与分支（没合并的改动也删），最后删记录。页面当场不再列出。
   * `remember`：用户删掉对话的留一行结果作前情，移除项目、来源的不留。中途失败的记录留着，下次启动接着删。
   * `keepCode`：删之前没提示过用户，没合并的分支留着，还在的会话只归档；记在工单上，接着删时照旧。
   * 执行器正驱动它时只标记、停下，等那一轮退出再删（{@link finish}）：它可能正在建 worktree 或会话，现在删会漏掉。这里不等，删除可能就是它自己的对话引起的，等它会互相卡住。
   */
  async destroy(id: string, remember = false, keepCode = false): Promise<void> {
    if (!this.tickets.get(id)) return
    for (const key of [id, `resume:${id}`]) { clearTimeout(this.delayed.get(key)); this.delayed.delete(key) }
    await this.update(id, { deleted: true, news: null, ...keepCode ? { keepCode } : {} })
    if (this.active.has(id)) this.removing.set(id, remember)
    // 用户删掉的就是它的对话时，这里已经没有会话可停，会报错；照样往下删
    await this.agents.get(id)?.then(({ agent }) => agent.cancel({ kind: 'user' })).catch(() => {})
    if (this.active.has(id) || !this.tickets.get(id)) return
    this.removing.delete(id)
    await this.release(id)
    // 现读：停下它的这会儿会话可能才建好
    const ticket = this.tickets.get(id)
    if (!ticket) return
    try {
      if (ticket.keepCode) {
        const left = ticket.sessionId && !await this.sessionGone(ticket.sessionId)
        if (left) await this.home.workspaceRegistry.archiveSession(ticket.sessionId!, { stopActivity: true })
        await this.branches.retire(ticket)
        if (left) await this.leaveWorktree(ticket)
      } else {
        if (ticket.sessionId) await this.home.sessionLog.delete(ticket.sessionId)
        await this.branches.discard(ticket)
      }
      this.undelivered.delete(id)
      this.stalled.delete(id)
      this.steps.delete(id)
      await deleteTicket(this.store, id, remember)
    } catch (error) {
      this.home.logger.warn(`superagent: delete ticket ${id} failed: ${String(error)}`)
    }
    this.deps.changed()
  }

  /** 执行器驱动的一轮退出了：期间被删掉的现在删，其余的该收起就收起（在它自己的工具调用里放手会取消这一轮）。 */
  private async finish(id: string): Promise<void> {
    this.active.delete(id)
    this.steps.delete(id)
    const remember = this.removing.get(id)
    await (remember === undefined ? this.rest(id) : this.destroy(id, remember))
    this.pump()
  }

  /** 一个项目里的工单。 */
  inProject(path: string): Ticket[] { return [...this.tickets.entries()].map(([, ticket]) => ticket).filter(ticket => ticket.repo === path && !ticket.deleted) }

  // ── 用户在页面上的操作 ──────────────────────────────────────────────

  /** 用户在对话里交代的一件事：直接排队开工，不先列为提议。`request` 是用户的原话与附件。 */
  async create(input: { title: string; summary: string; steps: string[]; repo: string | null; request: UserContent[] }): Promise<Ticket> {
    const now = Date.now(), id = newTicketId(now)
    const ticket: Ticket = {
      id, title: input.title, status: 'queued', createdAt: now, updatedAt: now, activeAt: now, endedAt: null, triggerIds: [], threads: [],
      judgment: input.summary, steps: input.steps, repo: input.repo, sessionId: null, worktree: null, reportedAt: null, inbox: [], byUser: true, request: input.request,
    }
    await this.tickets.put(id, ticket)
    this.deps.changed()
    this.pump()
    return ticket
  }

  /**
   * 把用户在主对话里对这张工单说的话送过去，当作用户在它的会话里说的。还没开工的先记着，随第一条消息送达（返回 `kept`）；
   * 正在跑的插进这一轮。`note` 是助理补的一句背景（用户只说「第二件」时工单看不懂），与原话分开、不冒充用户。暂停时也能说，同页面上直接回复。
   */
  async tell(id: string, content: UserContent[], note: string, source: { forwardedFrom: string; picked?: boolean }): Promise<'sent' | 'kept'> {
    const found = this.tickets.get(id)
    if (!found || found.deleted) throw new Error(`no ticket ${id}`)
    let before: Ticket | undefined
    const ticket = await this.update(id, current => {
      before = current
      if (!current.sessionId || current.awaitingBrief) return { request: [...current.request ?? [], { type: 'text', text: note }, ...content] }
      return NEEDS_ME.includes(current.status) ? { options: null, news: null } : {}
    })
    if (!ticket.sessionId || ticket.awaitingBrief) return 'kept'
    try {
      const owned = ticket.status === 'running' ? await this.session(ticket) : await this.wake(ticket)
      await owned.agent.inject(createUserMessage({ content: [{ type: 'text', text: note }], source: { kind: 'superagent-ticket' } }))
      await owned.agent.steer(createUserMessage({ content, source: { kind: 'user', ...source } }))
      return 'sent'
    } catch (error) {
      if (error instanceof WorktreeFailed) await this.stall(id)
      if (this.tickets.get(id)) await this.update(id, current => NEEDS_ME.includes(current.status) && !current.options ? { options: before?.options ?? null } : {})
      throw error
    }
  }

  /** 开始一条提议；没开过工就收起了的也能再开始。 */
  async accept(id: string): Promise<void> {
    if (!this.allowed(id)) throw new Paused()
    if (this.tickets.get(id)?.sessionId) throw new Error(`ticket ${id} has already started`)
    await this.transition(id, ['suggested', ...HANDLED], { status: 'queued', activeAt: Date.now(), news: null })
  }

  /**
   * 中断的工单接着做：给会话发一条继续消息。同用户自己在会话里发消息，不经排队、不占执行位置（`onStatus` 跟着改状态）；
   * 只对中断了的工单，暂停时不发。
   */
  async resume(id: string): Promise<void> {
    if (!this.allowed(id)) throw new Paused()
    const ticket = this.tickets.get(id)
    if (!ticket || !NEEDS_ME.includes(ticket.status) || !ticket.interrupted || !ticket.sessionId || this.active.has(id)) throw new Error(`ticket ${id} cannot resume`)
    const owned = await this.wake(ticket)
    // 用户停止时排队的输入留着：之前发的继续消息还没送出时先撤掉，免得同一句之后再发一遍
    for (const message of await owned.agent.inbox.nextTurn) {
      if (message.source?.kind === 'superagent-ticket' && message.content.some(part => part.type === 'text' && part.text === RESUME_INPUT)) await owned.agent.inbox.remove(message.id)
    }
    await owned.agent.followup(createUserMessage({ content: [{ type: 'text', text: RESUME_INPUT }], source: { kind: 'superagent-ticket' } }))
  }

  /**
   * 页面上点选并确认的回复选项：当作用户在会话里发了这一条，带 `picked` 标记：选项是模型写的，不能当作用户的原话去改长期要求（同用户自己打字，不经排队、不占执行位置，`onStatus` 跟着改状态）。
   * 暂停时也能发，同用户在已有对话里自行回复。先清掉选项，免得连点发两次；没发出去时放回来，让用户能重选。
   */
  async answer(id: string, index: number): Promise<void> {
    const ticket = this.tickets.get(id)
    const text = ticket?.options?.[index]
    if (!ticket || !text || !NEEDS_ME.includes(ticket.status) || !ticket.sessionId || (this.active.has(id) && this.revisiting !== id)) throw new Error(`ticket ${id} cannot answer`)
    await this.update(id, { options: null, news: null })
    try {
      const owned = this.active.has(id) ? await this.session(ticket) : await this.wake(ticket)
      await owned.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', picked: true } }))
    } catch (error) {
      // 期间状态变了、有了新选项或工单被删掉的不动
      if (this.tickets.get(id)) await this.update(id, current => NEEDS_ME.includes(current.status) && !current.options ? { options: ticket.options ?? null } : {})
      throw error
    }
  }

  /**
   * 主动助理自己回头推进一张等着用户的工单（`revisit.ts` 挑的）。期间不改工单状态：模型交回了结果才变（`report`），
   * 没有新东西、失败、被停下或应用退出时工单原样不动，也不算一次互动。来源全关时也看：等着用户的事与来源无关。位置占满、有工单在排队时不动，这次不再试。
   * 用户在这期间说了话而没得到交代的，按平常的规则记为卡住了。
   */
  async revisit(id: string, reason: string): Promise<void> {
    const ticket = this.tickets.get(id)
    if (this.disposed || !ticket || !canRevisit(ticket, Date.now()) || this.busy || this.active.has(id) || this.stalled.has(id)) return
    this.active.add(id)
    this.revisiting = id
    const at = Date.now()
    try {
      const owned = await this.wake(ticket)
      // 准备期间用户已经接着说了或说了不用管：不打扰
      const current = this.tickets.get(id)
      if (this.disposed || !current || !canRevisit(current, at) || await owned.agent.status === 'running') return
      await owned.agent.followup(createUserMessage({ content: [{ type: 'text', text: revisitTicketInput(reason) }], source: { kind: 'superagent-ticket' } }))
      await owned.agent.whenIdle()
      const spoke = (this.tickets.get(id)?.reportedAt ?? 0) >= at
      // 不走 `update`：没有新东西时不动更新时间
      await this.tickets.update(id, latest => ({ ...latest, revisits: [...latest.revisits ?? [], { at, spoke }] }))
      if (this.disposed) return
      const said = storyLines(await owned.agent.session.readEvents()).filter(line => line.who === 'user' && line.at >= at).at(-1)
      const after = this.tickets.get(id)!
      if (said && this.wanted(id) && (after.reportedAt ?? 0) < said.at) await this.block(id, { interrupted: true })
    } catch (error) {
      this.home.logger.warn(`superagent: revisit ticket ${id} failed: ${String(error)}`)
      if (error instanceof WorktreeFailed) await this.stall(id)
    } finally {
      this.revisiting = null
      await this.finish(id)
    }
  }

  /** 忽略一条还没同意的提议：等于不再跟进。 */
  async dismiss(id: string): Promise<void> {
    if (this.tickets.get(id)?.status !== 'suggested') throw new Error(`ticket ${id} is not a suggestion`)
    await this.leave(id)
  }

  /** 用户说不用管了：停下正在做的，收进「已处理」，同一件事的新消息也忽略。对话、改动按平常的期限留着，用户再回复就接着做。 */
  async leave(id: string): Promise<void> {
    const found = this.tickets.get(id)
    if (!found || found.deleted) throw new Error(`no ticket ${id}`)
    await this.update(id, { status: 'dismissed', activeAt: Date.now(), options: null, inbox: [], news: null, interrupted: false })
    for (const key of [id, `resume:${id}`]) { clearTimeout(this.delayed.get(key)); this.delayed.delete(key) }
    await this.agents.get(id)?.then(({ agent }) => agent.cancel({ kind: 'user' }), () => {})
    // 正在驱动的由那一轮跑完后收
    await this.rest(id)
    this.pump()
  }

  private async transition(id: string, from: readonly TicketStatus[], patch: Partial<Ticket>): Promise<Ticket> {
    const ticket = this.tickets.get(id)
    if (!ticket || ticket.deleted || !from.includes(ticket.status)) throw new Error(`ticket ${id} cannot change from ${ticket?.status ?? 'missing'}`)
    const next = await this.update(id, patch)
    this.pump()
    return next
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const timer of this.delayed.values()) clearTimeout(timer)
    this.delayed.clear()
    await Promise.all([...this.agents.keys()].map(id => this.release(id)))
    await Promise.all(this.closing.values())
  }
}
