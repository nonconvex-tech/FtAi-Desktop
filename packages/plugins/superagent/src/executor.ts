/**
 * 执行：每个工单一个普通会话（侧栏里照常排、行上带主动助理的图标，工单结束后归档），在本地 worktree 里干活，「替我审批」预设。推送与写托管平台只在用户本人发起的轮次放行，读关着的来源（来源声明的工具）一律拒绝，都由关口判断。
 *
 * - 位置：同时跑的轮次最多 N 个（默认 3，不给用户设置），另留 1 个只给转进已有工单的后续事件；后续事件排在新工单前面。
 *   用户自己进会话对话不经这里，不占位置。
 * - 先写记录再执行：worktree 与会话 id 建好就记进工单；重启后续上开着的工单的会话（重新挂上工具），没开始的照常排队。
 * - 一轮结束而工单还在「进行中」（没有交回结果）时记为受阻，放进「待我处理」。用户在会话里自己发消息时同样跟着会话的运行与空闲
 *   改状态（`agent/status`）。
 * - 工单的结束：执行模型在会话里报 `done`、`dropped`，或用户在页面上忽略建议、终止。结束时放手并归档会话、收尾 worktree
 *   （`finalize`）；用户驱动的那一轮里结束的，等这一轮说完、会话空闲了再收尾（`onStatus`）。
 * - 用户在侧栏删掉工单的会话就是删掉这个工单：worktree 照结束时的办法收尾，再删记录（`forgetSessions`）。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import type { Context } from 'cordis'
import { createUserMessage, type OwnedAgent } from '@ftai/plugin-sdk/host'
import type {} from '@ftai/plugin-sdk-internal/host'
import { followupInput, RESUME_INPUT, revisitTicketInput, ticketBrief, workerPrompt, type SourceHint } from './prompts.ts'
import { agentOptions as toOptions, modelOf } from './models.ts'
import { byPriority, deleteTicket, ENDED, ENDED_KEEP_MS, isLive, recentEnded, siblingTickets, ticketsOf } from './routing.ts'
import type { HostClient } from './sources/hosting.ts'
import { patchState, state, type KeptBranch, type Store } from './store.ts'
import { addSubmoduleWorktrees, branchTip, commitAll, commitSubmodules, currentBranch, deleteBranch, hasBranch, isDirty, landedAt, pruneWorktrees, removeSubmoduleWorktrees, removeWorktree, switchBase, ticketBranches, unmergedCommits, type SubmoduleSetup } from './git.ts'
import { retryDelay } from './eval.ts'
import { canRevisit, storyLines } from './revisit.ts'
import { doneItems, gitReadTool, handbackTool, logLine, outboundGuard, readScopeGuard, replyOptions, quotesUser, reportTool, sourceOffGuard, switchBaseTool, userTurn, type ReportInput } from './tools.ts'
import type { Ticket, TicketStatus, Trigger } from './types.ts'
import { isRunning } from './feed-on.ts'

/** 工单会话的权限预设：「替我审批」，审批请求交给审查者，后台运行时不停下来等人。 */
export const TICKET_PRESET = 'guardian'

export interface ExecutorDeps {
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
/** 同时执行的新工单数；另留 1 个位置给后续事件。不给用户改。 */
export const CONCURRENCY = 3
/** 待我处理：用户在会话里发消息时改回进行中。 */
const NEEDS_ME: readonly TicketStatus[] = ['waiting', 'ready', 'blocked']
/** 启动时续不上工单会话时最多试几次，每次隔多久。 */
export const MAX_RESUME_ATTEMPTS = 5
const RETRY_MS = 60_000
/** 留着的分支多久复查一次。 */
const SWEEP_MS = 24 * 3600_000
/** 结束时 worktree 里还有没提交的改动：先提交到工单分支上再收尾。 */
const LEFTOVER_COMMIT = 'superagent: uncommitted work when the ticket ended'

/**
 * 启动时发现上次退出时还在跑的工单：记为中断。没自动续过、有会话、开着来源时自动续一次（不记汇报时间）；
 * 否则（含恢复过的）交给用户（记汇报时间，按卡住了处理），页面给「继续」。
 */
export function interruptedOnStart(ticket: Ticket, active: boolean, now: number): { auto: boolean; patch: Partial<Ticket> } {
  const auto = !ticket.autoResumed && !ticket.restored && !!ticket.sessionId && active
  return { auto, patch: { status: 'blocked', interrupted: true, ...auto ? { autoResumed: true } : { reportedAt: now } } }
}

/** 一个来源都没开时不接受执行类操作（建议转执行、继续）；`ticketAction` 据此给界面稳定的 `reason`。 */
export class Paused extends Error {
  constructor() { super('paused') }
}

/** 结束的工单，没应用的分支留到什么时候：用户确认连改动一起删的马上删；完成的留到应用为止（null，用户可能自己合）；其余（助理自己判断无需处理）留 7 天，防它判断错。 */
export function keepUntil(ticket: Pick<Ticket, 'status' | 'discard' | 'endedAt'>, now: number): number | null {
  return ticket.discard ? now : ticket.status === 'done' ? null : (ticket.endedAt ?? now) + ENDED_KEEP_MS
}

/** 留着的分支到期了没有，到期的没应用也删。`tip` 是它此刻指向的提交：结束后有人在上面接着提交了的不按期限删。 */
export function expired(item: Pick<KeptBranch, 'tip' | 'expiresAt'>, now: number, tip: string | null): boolean {
  return item.expiresAt !== null && now >= item.expiresAt && tip === item.tip
}

/** 结束时还有没应用到别处的改动：页面据此弹确认，说明会一并删除。 */
export class Unapplied extends Error {
  constructor() { super('unapplied changes') }
}

/** 工单的 worktree 不在了（被用户或别的工具删掉）。 */
class MissingWorktree extends Error {
  constructor(path: string) { super(`worktree ${path} is missing`) }
}

export class Executor {
  /** 工单 → 持有的会话。开着的工单一直持有，用户进会话对话时工具也在。 */
  private readonly agents = new Map<string, Promise<OwnedAgent>>()
  /** 正在由这里驱动一轮的工单；值是这一轮是不是后续事件（占预留位置）。 */
  private readonly active = new Map<string, boolean>()
  /** `active` 里正在回头看的那张：期间用户照样能点回复选项，排在这一轮后面。 */
  private revisiting: string | null = null
  /** 会话建不起来（排队的新工单）、续不上（启动时开着的工单）或后续事件送不进去、等一会儿再试的工单，与对应的计时器。 */
  private readonly delayed = new Map<string, ReturnType<typeof setTimeout>>()
  /** 说明或后续事件连续几次没送进会话，送到了清零：据此拉长重试间隔。 */
  private readonly undelivered = new Map<string, number>()
  /** 结束收尾（`finalize`）：每个工单只做一次。 */
  private readonly finishing = new Map<string, Promise<void>>()
  private disposed = false
  /** 上次复查留着的分支的时间；每次启动重新算。 */
  private sweptAt = 0
  /** worktree 被删了的工单：不再交付后续事件（每次都会失败），等用户终止；重启后重新检查。 */
  private readonly stalled = new Set<string>()

  constructor(private readonly home: Context, private readonly store: Store, private readonly deps: ExecutorDeps, private readonly limit = CONCURRENCY) {
    // 用户自己在工单会话里发消息：执行器没在驱动它，会话的运行与空闲就是这一轮的开始与结束
    home.on('agent/status', ({ agent, status }) => { void this.onStatus(agent.id, status) })
    home.on('session/deleted', ids => { void this.forgetSessions(ids).catch((error: unknown) => home.logger.warn(`superagent: delete tickets of deleted sessions failed: ${String(error)}`)) })
  }

  private get tickets() { return this.store.table('tickets') }

  private async update(id: string, patch: Partial<Ticket> | ((ticket: Ticket) => Partial<Ticket> | null)): Promise<Ticket> {
    const now = Date.now()
    const next = await this.tickets.update(id, ticket => {
      const fields = typeof patch === 'function' ? patch(ticket) : patch
      if (!fields) return ticket
      // 结束时记下时间；恢复时由 `restore` 清掉
      const ending = fields.status !== undefined && ENDED.includes(fields.status) && !ENDED.includes(ticket.status)
      return { ...ticket, ...fields, updatedAt: now, ...ending ? { endedAt: now } : {} }
    })
    this.deps.changed()
    return next
  }

  /** 执行位置都占满了：新工单的 N 个，加留给后续事件与回头看的 1 个。 */
  get full(): boolean { return this.active.size >= this.limit + 1 }

  /** 按记录排下一批：先给有后续事件的工单，再按执行先后开新工单。 */
  pump(): void {
    if (this.disposed || !isRunning(state(this.store))) return
    const tickets = [...this.tickets.entries()].map(([, ticket]) => ticket).sort((a, b) => a.createdAt - b.createdAt)
    // 有会话、有待交付事件的开着的工单（建议还没被接受的不算）
    for (const ticket of tickets) {
      if (this.full) return
      if (isLive(ticket) && ticket.status !== 'suggested' && ticket.status !== 'queued' && ticket.sessionId && ticket.inbox.length && !this.active.has(ticket.id) && !this.stalled.has(ticket.id) && !this.delayed.has(ticket.id)) this.run(ticket.id, true)
    }
    // 新工单最多占 N 个，总数不超过 N + 1：预留的那 1 个只有后续事件能用
    const fresh = () => [...this.active.values()].filter(followup => !followup).length
    for (const ticket of [...tickets].sort(byPriority)) {
      if (fresh() >= this.limit || this.full) return
      if (ticket.status === 'queued' && (!ticket.sessionId || ticket.awaitingBrief) && !this.active.has(ticket.id) && !this.delayed.has(ticket.id)) this.run(ticket.id, false)
    }
  }

  private run(id: string, followup: boolean): void {
    this.active.set(id, followup)
    void this.turn(id).catch(async (error: unknown) => {
      this.home.logger.warn(`superagent: ticket ${id} failed: ${String(error)}`)
      const status = this.tickets.get(id)?.status
      if (error instanceof MissingWorktree) await this.markMissing(id)
      else if (status === 'running' || status === 'queued') await this.update(id, { status: 'blocked', reportedAt: Date.now() })
    }).finally(async () => {
      this.active.delete(id)
      // 这一轮里结束的（交回无需处理、完成，或被终止）：这一轮跑完再收尾（在它自己的工具调用里放手会取消这一轮）
      const ticket = this.tickets.get(id)
      if (ticket && !isLive(ticket)) await this.finalize(id)
      this.pump()
    })
  }

  /**
   * 说明或后续事件没能送进会话（会话打不开、没登录、模型不可用）：工单状态不动、消息留着，隔一会儿再试，间隔逐渐拉长。
   * 不能立刻重来（`pump` 会马上再挑中它，空转），也不改成待我处理：用户做不了什么。用户可以终止。
   */
  private defer(id: string, error: unknown): void {
    if (this.disposed || !isLive(this.tickets.get(id)!)) return
    const count = (this.undelivered.get(id) ?? 0) + 1
    this.undelivered.set(id, count)
    this.home.logger.warn(`superagent: ticket ${id} could not reach its session (attempt ${String(count)}), retry later: ${String(error)}`)
    clearTimeout(this.delayed.get(id))
    this.delayed.set(id, setTimeout(() => { this.delayed.delete(id); this.pump() }, retryDelay(count)))
  }

  /** 驱动一轮：没开始的先建 worktree 与会话、发工单说明；开着的交付待交付的事件。每次等待之后都查一下工单是不是已被终止。 */
  private async turn(id: string): Promise<void> {
    let ticket = this.tickets.get(id)
    if (!ticket || !isLive(ticket)) return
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
        if (!isLive(this.tickets.get(id)!)) return
      }
      // 子模块每次发说明前都对一遍（已挂好的跳过）：建好 worktree 后建会话失败、下一轮重来时照样挂上
      let submodules: SubmoduleSetup[] = []
      if (ticket.repo && ticket.worktree) {
        submodules = await addSubmoduleWorktrees(ticket.repo, ticket.worktree.path, ticket.worktree.branch).catch((error: unknown) => {
          this.home.logger.warn(`superagent: submodule worktrees for ticket ${id} failed: ${String(error)}`)
          return []
        })
        if (!isLive(this.tickets.get(id)!)) return
      }
      const events = [...ticket.triggerIds, ...ticket.inbox].map(item => triggers.get(item)).filter((item): item is Trigger => item !== undefined)
      // 起点先用默认分支，用户这份仓库在哪个分支一并告诉模型，由它看完事情决定要不要换（superagent_switch_base）
      // 前情：同一仓库或同一线程最近结束的工单
      const { repo, threads } = ticket
      const ended = recentEnded(this.store, Date.now(), record => (!!repo && record.repo === repo) || record.threads.some(thread => threads.includes(thread)), ticket.id)
      text = ticketBrief(ticket, events, ticket.worktree, ticket.repo ? await currentBranch(ticket.repo) : null, worktreeError, submodules, ended, siblingTickets(this.store, id, events.map(event => event.id)),
        repo ? undefined : { repos: await this.deps.repos(), projects: await this.deps.projects() })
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
    if (this.disposed || !isRunning(state(this.store)) || !isLive(this.tickets.get(id)!)) return
    const delivered = ticket.inbox
    let owned: OwnedAgent
    try {
      owned = await this.session(ticket)
      if (!isLive(this.tickets.get(id)!)) return
      // 会话开着时 worktree 被删：发消息时宿主会把目录退回项目目录（用户自己的仓库），这里抛出、不发，进卡住了
      await this.enterWorktree(ticket, owned)
    } catch (error) {
      if (error instanceof MissingWorktree) throw error
      this.defer(id, error)
      return
    }
    // 建会话或切目录期间暂停：保留队列与待交付消息，再开启时复用已经建好的会话。
    if (this.disposed || !isRunning(state(this.store)) || !isLive(this.tickets.get(id)!)) return
    const before = ticket.status
    ticket = await this.update(id, current => isLive(current) ? { status: 'running', awaitingBrief: false, inbox: current.inbox.filter(item => !delivered.includes(item)) } : {})
    if (!isLive(ticket)) return
    const putBack = () => this.update(id, current => current.status === 'running' ? { status: before, awaitingBrief: before === 'queued', inbox: [...delivered, ...current.inbox] } : {})
    if (this.disposed || !isRunning(state(this.store))) {
      await putBack()
      return
    }
    try {
      await owned.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'superagent-ticket' } }))
    } catch (error) {
      await putBack()
      this.defer(id, error)
      return
    }
    this.undelivered.delete(id)
    await owned.agent.whenIdle()
    // 一轮结束还在「进行中」：没有交回结果，交给用户
    if (this.tickets.get(id)?.status === 'running') {
      await this.update(id, { status: 'blocked', reportedAt: Date.now(), interrupted: true })
    }
  }

  /**
   * 用户自己在工单会话里对话：会话开始运行而执行器没在驱动它、工单在待我处理时改成进行中；回到空闲时还在进行中（这一轮没交回状态）
   * 记为卡住了，同执行器一轮结束的规则。执行器驱动的轮次由 `turn` 自己改状态。
   * 状态在写入时才看：一轮马上失败时「运行」与「空闲」几乎同时到，先读后写会在「运行」落下之前读到旧状态，工单就一直停在进行中。
   */
  private async onStatus(sessionId: string, status: 'idle' | 'running'): Promise<void> {
    const entry = [...this.tickets.entries()].find(([, ticket]) => ticket.sessionId === sessionId)
    if (!entry || this.active.has(entry[0])) return
    // 用户驱动的这一轮里交回了完成或无需处理：说完就收尾，不等下次启动
    if (!isLive(entry[1])) {
      if (status === 'idle' && this.agents.has(entry[0])) await this.finalize(entry[0])
      return
    }
    await this.update(entry[0], current => {
      if (status === 'running') return NEEDS_ME.includes(current.status) ? { status: 'running', interrupted: false, options: null } : null
      // worktree 没了的继续不下去，不给「继续」
      return current.status === 'running' ? { status: 'blocked', reportedAt: Date.now(), interrupted: !current.worktree || existsSync(current.worktree.path) } : null
    })
  }

  /**
   * 持有工单的会话：没有时新建（记下会话 id、设预设），有时续上；都重新挂上工具。
   * 不在这里换到 worktree：worktree 被删时会话照样持有（关口与交回结果的工具留着，结束时能放手），由调用方 `enterWorktree` 发现并进卡住了。
   */
  private session(ticket: Ticket): Promise<OwnedAgent> {
    let pending = this.agents.get(ticket.id)
    if (!pending) {
      pending = this.open(ticket)
      this.agents.set(ticket.id, pending)
      pending.catch(() => { if (this.agents.get(ticket.id) === pending) this.agents.delete(ticket.id) })
    }
    return pending
  }

  private async open(ticket: Ticket): Promise<OwnedAgent> {
    const id = ticket.id
    const setup = (agentCtx: Context) => {
      agentCtx.tools.register(reportTool(input => this.report(id, input)))
      agentCtx.tools.register(handbackTool((triggerId, reason) => this.handback(id, triggerId, reason)))
      agentCtx.tools.register(gitReadTool(this.deps.git))
      // 没有仓库的工单没有 worktree，也就没有起点可换
      if (ticket.worktree) agentCtx.tools.register(switchBaseTool(base => this.switchBase(id, base)))
      // 先拦关着的来源的工具：它们多由别的插件全局注册、不受工单会话限制，按调用时的开关判断，用户中途关掉也立刻生效
      agentCtx.tools.guard(async execution => sourceOffGuard(this.deps.blockedTools(), execution.name) ?? await outboundGuard(execution.arguments, execution.name, () => this.mayPublish(id)) ?? readScopeGuard(execution.arguments, execution.name, this.deps.appData, homedir()), { failClosed: true })
      agentCtx.systemPrompt.section({ name: 'superagent-ticket', order: 900, text: () => workerPrompt(this.deps.hints(), this.tickets.get(id)?.restored ? `superagent/${id}` : null) })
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
   * 把会话的目录对到工单的 worktree（建在项目里的会话起点是项目目录；每轮与续上时都再对一次，用户可能换过）。
   * worktree 被删了时这里失败、工单进卡住了：不让会话退回用户自己的仓库目录里干活。
   * 恢复过的工单，原来的 worktree 结束时拆了，换回用户的项目目录：宿主不替托管 worktree 退回，不换的话这个会话每一轮都报错。
   * 目录还在时不动，那是用户自己换的。
   */
  private async enterWorktree(ticket: Ticket, owned: OwnedAgent): Promise<void> {
    if (!ticket.worktree) {
      if (ticket.restored && ticket.repo && !existsSync(await this.home.workingDirectory.get(owned.agent.id))) await this.home.workingDirectory.set(owned.agent.id, ticket.repo)
      return
    }
    if (!existsSync(ticket.worktree.path)) throw new MissingWorktree(ticket.worktree.path)
    await this.home.workingDirectory.set(owned.agent.id, ticket.worktree.path)
  }

  /**
   * worktree 没了：等着用户回复、交了结果的工单也改成卡住了，后续事件留着不交付（`stalled`），要用户来终止。
   * `stalled` 只在内存里：重启后 `restore` 续上会话时再查一次 worktree。
   */
  private async markMissing(id: string): Promise<void> {
    const status = this.tickets.get(id)?.status
    if (status === undefined || ENDED.includes(status)) return
    this.stalled.add(id)
    await this.update(id, { status: 'blocked', reportedAt: Date.now() })
  }

  /** 换工单分支的起点：只在开工前（没有改动、没有新提交），记下新的起点与提交。 */
  private async switchBase(id: string, base: string): Promise<{ base: string; head: string }> {
    const ticket = this.tickets.get(id)
    if (!ticket || !isLive(ticket)) throw new Error('This ticket has ended; do not continue it.')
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
    // 恢复过的工单没有 worktree，它的分支名在留着的分支里
    const at = await landedAt(ticket.repo!, commit, ticket.worktree?.branch ?? this.kept(ticket.id)[0]?.branch)
    return at !== null && at >= Math.floor(since / 1000) * 1000
  }

  private async report(id: string, input: ReportInput): Promise<void> {
    const ticket = this.tickets.get(id)
    if (!ticket || !isLive(ticket)) throw new Error('This ticket has ended; do not continue it.')
    const status = REPORT_STATUS[input.state]
    // 有仓库的事项，自己判断完成时要给出解决它的提交，由这里核对：只靠提示词时，流水线日志读不到、本机测试通过，模型就会报完成。用户本人这一轮说了完成的照办，要引出原话：只看是不是用户发起的，随便问一句进展也会放过
    if (status === 'done' && ticket.repo && !quotesUser(input.user_said, await this.userTurn(id)) && !await this.fixLanded(ticket, input.fixed_by)) {
      throw new Error('Not recorded: done needs fixed_by, a commit newer than the event this ticket came from and on a branch other than this ticket\'s, or user_said, the user\'s exact words in the message you are answering that say it is finished. Checks that pass on this computer do not show that the problem is gone where it was seen. Without either, call superagent_report again with state ready and options for the user, not dropped, and say in your reply what you checked, what you could not read and what the user can check.')
    }
    // 选项只给还要用户处理的状态；结束了的不留
    const options = NEEDS_ME.includes(status) ? replyOptions(input.options) : null
    // 「处理结果」每次交回都换成这一次的；没给的不清掉上一次的（追问的回合常只答问题），结束时存进结束记录
    const done = doneItems(input.done)
    // 连改动一起删只认用户本人这一轮说的，别人的消息或模型自己判断的不算
    const discard = status === 'dropped' && input.discard === true && await this.askedByUser(id)
    const at = Date.now()
    // 要做的事变了：事项与会话一起换标题。会话标题用户改过时宿主不换；换不成不影响交回状态
    const title = logLine(input.title)
    if (title && title !== ticket.title && ticket.sessionId) {
      await this.home.sessionLog.retitle(ticket.sessionId, ticket.title, title).catch((error: unknown) => this.home.logger.warn(`superagent: retitle ticket ${id} failed: ${String(error)}`))
    }
    // 首页日志只记做好的与完成的；这次没写短句时沿用上一次的
    const logged = status === 'ready' || status === 'done'
    await this.update(id, current => ({
      status, reportedAt: at, interrupted: false, autoResumed: false, options, ...done ? { done } : {}, ...title ? { title } : {}, ...discard ? { discard } : {},
      ...logged ? { log: { at, text: logLine(input.log) ?? current.log?.text ?? null } } : {},
    }))
  }

  /** 退回一个转来的事件：重新评估，不再转给这个工单。 */
  private async handback(id: string, triggerId: string, reason: string): Promise<boolean> {
    const triggers = this.store.table('triggers')
    const trigger = triggers.get(triggerId)
    const ticket = this.tickets.get(id)
    // 工单自己的起因不能退回，只能退回转来的
    if (!trigger || !ticketsOf(trigger).includes(id) || !ticket || ticket.triggerIds.includes(triggerId)) return false
    // 同时给了别的工单的，由它们接着处理，不重新评估
    const left = ticketsOf(trigger).filter(owner => owner !== id)
    await triggers.put(triggerId, { ...trigger, status: left.length ? 'routed' : 'pending', ticketIds: left, ticketId: null, rejectedBy: [...trigger.rejectedBy, id], handedBack: reason })
    await this.update(id, current => ({ inbox: current.inbox.filter(item => item !== triggerId) }))
    if (!left.length) this.deps.reassess()
    return true
  }

  /** 启动时续上开着的、有会话的工单（重新挂上工具），让用户进会话时能照常交回结果。 */
  async resumeAll(): Promise<void> {
    // 结束了、会话却没归档的（归档没成功，或结束在会归档之前）：补上，免得留在侧栏里
    const archived = new Set(await this.home.workspaceRegistry.archivedSessionIds().catch(() => null) ?? [])
    // 旧版本的「失败」「已停止」并进「卡住了」：停止的原先算已结束，记过结束时间，清掉。旧版本「继续」排着队的、有会话的同样交给用户
    for (const [id, ticket] of [...this.tickets.entries()]) {
      if ((ticket.status as string) === 'failed' || (ticket.status as string) === 'stopped') await this.update(id, { status: 'blocked', endedAt: null })
      else if (ticket.status === 'queued' && ticket.sessionId && !ticket.awaitingBrief) await this.update(id, { status: 'blocked' })
    }
    // 会话在插件没跑的时候被删掉的：听不到事件，在这里补上。说明还没发过的会话可能只是没落盘，重新建一个
    for (const [id, ticket] of [...this.tickets.entries()]) {
      if (!ticket.sessionId || ticket.deleted || !await this.sessionGone(ticket.sessionId)) continue
      if (isLive(ticket) && ticket.awaitingBrief) await this.update(id, { sessionId: null })
      else await this.remove(id)
    }
    for (const [, ticket] of [...this.tickets.entries()]) {
      // 用户驱动的那一轮里结束的、上次收尾没做完的：在这里补上归档与 worktree 收尾
      if (ENDED.includes(ticket.status)) {
        if (ticket.sessionId && !ticket.deleted && !archived.has(ticket.sessionId)) await this.archive(ticket)
        await this.cleanup(ticket)
        await this.erase(ticket.id)
        continue
      }
      if (isLive(ticket) && ticket.sessionId) await this.reattach(ticket.id)
      // 上次退出时正在跑的：中断的那一轮续不上，记为中断。没自动续过、开着来源时发一条继续消息自动续一次；
      // 续过的再中断（如一跑就让应用退出）不再自动续，免得每次启动都重来，交给用户点「继续」
      if (ticket.status === 'running' && !this.active.has(ticket.id)) {
        const { auto, patch } = interruptedOnStart(ticket, isRunning(state(this.store)), Date.now())
        await this.update(ticket.id, patch)
        if (auto) void this.autoResume(ticket.id)
      }
    }
    this.pump()
  }

  /**
   * 续上开着的工单的会话、挂上工具。续不上（如启动时模型清单还在加载，宿主报 provider 不可用）隔一会儿再试，直到续上或工单结束：
   * 否则用户进这个会话对话时没有交回结果的工具，要等下次重启。最多试 `MAX_RESUME_ATTEMPTS` 次（约 5 分钟），之后只记日志不再试，
   * 免得会话已不在（被删）时一直重试；之后有后续事件交付或下次启动时还会再续。worktree 不在了：会话照样持有，工单进卡住了，不再试。
   */
  private async reattach(id: string, attempt = 1): Promise<void> {
    const ticket = this.tickets.get(id)
    if (this.disposed || !ticket || !isLive(ticket) || !ticket.sessionId) return
    try {
      await this.enterWorktree(ticket, await this.session(ticket))
      // 等着续上的期间转来的后续事件
      this.pump()
    } catch (error) {
      if (error instanceof MissingWorktree) {
        this.home.logger.warn(`superagent: ticket ${id} worktree is gone, marking it blocked: ${String(error)}`)
        await this.markMissing(id)
        return
      }
      const giveUp = attempt >= MAX_RESUME_ATTEMPTS
      this.home.logger.warn(`superagent: resume ticket ${id} failed (attempt ${String(attempt)}), ${giveUp ? 'giving up until next start' : 'retry later'}: ${String(error)}`)
      if (this.disposed || giveUp) return
      clearTimeout(this.delayed.get(id))
      this.delayed.set(id, setTimeout(() => { this.delayed.delete(id); void this.reattach(id, attempt + 1) }, RETRY_MS))
    }
  }

  /**
   * 启动时的自动续：同 `reattach`，续不上（模型清单还在加载）隔 `RETRY_MS` 再试，最多 `MAX_RESUME_ATTEMPTS` 次，
   * 免得唯一的一次自动续白白用掉。工单已不在等续（用户先点了继续、终止了、来源全关了）时不再试；
   * 试完还续不上的，补上 `reportedAt` 提醒用户，同没自动续的中断。计时器用单独的键，不和 `reattach` 的互相清掉。
   */
  private async autoResume(id: string, attempt = 1): Promise<void> {
    const key = `resume:${id}`
    try {
      await this.resume(id)
    } catch (error) {
      const ticket = this.tickets.get(id)
      const waiting = !this.disposed && isRunning(state(this.store)) && !!ticket && NEEDS_ME.includes(ticket.status) && !!ticket.interrupted && !this.active.has(id) && !this.stalled.has(id)
      if (!waiting) return
      const giveUp = attempt >= MAX_RESUME_ATTEMPTS
      this.home.logger.warn(`superagent: auto resume ticket ${id} failed (attempt ${String(attempt)}), ${giveUp ? 'leaving it to the user' : 'retry later'}: ${String(error)}`)
      if (giveUp) {
        await this.update(id, { reportedAt: Date.now() })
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

  /** 用户删掉了会话：归它们的工单一并删掉（结束了的也是）。 */
  async forgetSessions(sessionIds: readonly string[]): Promise<void> {
    for (const [id, ticket] of [...this.tickets.entries()]) {
      if (ticket.sessionId && !ticket.deleted && sessionIds.includes(ticket.sessionId)) await this.remove(id)
    }
    this.pump()
  }

  /**
   * 删掉一个会话已不在的工单：先按结束处理（页面当场不再列出），放手会话、收尾 worktree，再删记录。
   * 执行器正驱动它时由那一轮跑完后收尾（`run`、`revisit` 的 finally）。
   */
  private async remove(id: string): Promise<void> {
    for (const key of [id, `resume:${id}`]) { clearTimeout(this.delayed.get(key)); this.delayed.delete(key) }
    await this.update(id, ticket => ({ deleted: true, ...isLive(ticket) ? { status: 'dismissed' as const } : {} }))
    // 已经在收尾（或早就收过）的等它做完，再收一次把记录删掉
    await this.finishing.get(id)
    this.finishing.delete(id)
    if (!this.active.has(id)) await this.finalize(id)
  }

  /** 会话被删掉的工单收尾完了：删掉记录。worktree 没收成的留着（页面不列），下次启动再试。 */
  private async erase(id: string): Promise<void> {
    const ticket = this.tickets.get(id)
    if (!ticket?.deleted || ticket.worktree) return
    this.undelivered.delete(id)
    this.stalled.delete(id)
    await deleteTicket(this.store, id)
    this.deps.changed()
  }

  // ── 用户在页面上的操作 ──────────────────────────────────────────────

  /** 建议 → 执行；忽略建议（记为已终止）。 */
  async accept(id: string): Promise<void> {
    if (!isRunning(state(this.store))) throw new Paused()
    await this.transition(id, ['suggested'], { status: 'queued' })
  }

  /**
   * 中断的工单接着做：给会话发一条继续消息。同用户自己在会话里发消息，不经排队、不占执行位置（`onStatus` 跟着改状态）；
   * 只对中断了的工单，暂停时不发。
   */
  async resume(id: string): Promise<void> {
    if (!isRunning(state(this.store))) throw new Paused()
    const ticket = this.tickets.get(id)
    if (!ticket || !NEEDS_ME.includes(ticket.status) || !ticket.interrupted || !ticket.sessionId || this.active.has(id) || this.stalled.has(id)) throw new Error(`ticket ${id} cannot resume`)
    const owned = await this.session(ticket)
    await this.enterWorktree(ticket, owned)
    // 用户停止时排队的输入留着：之前发的继续消息还没送出时先撤掉，免得同一句之后再发一遍
    for (const message of await owned.agent.inbox.nextTurn) {
      if (message.source?.kind === 'superagent-ticket' && message.content.some(part => part.type === 'text' && part.text === RESUME_INPUT)) await owned.agent.inbox.remove(message.id)
    }
    await owned.agent.followup(createUserMessage({ content: [{ type: 'text', text: RESUME_INPUT }], source: { kind: 'superagent-ticket' } }))
  }

  /**
   * 页面上点选并确认的回复选项：当作用户在会话里发了这一条（同用户自己打字，不经排队、不占执行位置，`onStatus` 跟着改状态）。
   * 暂停时也能发，同用户在已有对话里自行回复。先清掉选项，免得连点发两次；没发出去时放回来，让用户能重选。
   */
  async answer(id: string, index: number): Promise<void> {
    const ticket = this.tickets.get(id)
    const text = ticket?.options?.[index]
    if (!ticket || !text || !NEEDS_ME.includes(ticket.status) || !ticket.sessionId || (this.active.has(id) && this.revisiting !== id)) throw new Error(`ticket ${id} cannot answer`)
    await this.update(id, { options: null })
    try {
      const owned = await this.session(ticket)
      await owned.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    } catch (error) {
      // 期间状态变了、有了新选项或工单被删掉的不动
      if (this.tickets.get(id)) await this.update(id, current => NEEDS_ME.includes(current.status) && !current.options ? { options: ticket.options ?? null } : {})
      throw error
    }
  }

  /**
   * 主动助理自己回头推进一张等着用户的工单（`revisit.ts` 挑的）。期间不改工单状态：模型交回了结果才变（`report`），
   * 没有新东西、失败、被停下或应用退出时工单原样不动。挑的这段时间里执行位置占满了也不动，这次不再试。用户在这期间说了话而没得到交代的，按平常的规则记为卡住了。
   */
  async revisit(id: string, reason: string): Promise<void> {
    const ticket = this.tickets.get(id)
    if (this.disposed || !isRunning(state(this.store)) || !ticket || !canRevisit(ticket) || this.full || this.active.has(id) || this.stalled.has(id)) return
    this.active.set(id, true)
    this.revisiting = id
    const at = Date.now()
    try {
      const owned = await this.session(ticket)
      await this.enterWorktree(ticket, owned)
      // 准备期间用户已经接着说了、结束了工单，或来源关了：不打扰
      const current = this.tickets.get(id)
      if (this.disposed || !isRunning(state(this.store)) || !current || !canRevisit(current) || await owned.agent.status === 'running') return
      await owned.agent.followup(createUserMessage({ content: [{ type: 'text', text: revisitTicketInput(reason) }], source: { kind: 'superagent-ticket' } }))
      await owned.agent.whenIdle()
      const spoke = (this.tickets.get(id)?.reportedAt ?? 0) >= at
      // 不走 `update`：没有新东西时不动更新时间，列表里不挪位置
      await this.tickets.update(id, latest => ({ ...latest, revisits: [...latest.revisits ?? [], { at, spoke }] }))
      if (this.disposed) return
      const said = storyLines(await owned.agent.session.readEvents()).filter(line => line.who === 'user' && line.at >= at).at(-1)
      const after = this.tickets.get(id)!
      if (said && isLive(after) && (after.reportedAt ?? 0) < said.at) await this.update(id, { status: 'blocked', reportedAt: Date.now(), interrupted: true })
    } catch (error) {
      this.home.logger.warn(`superagent: revisit ticket ${id} failed: ${String(error)}`)
      if (error instanceof MissingWorktree) await this.markMissing(id)
    } finally {
      this.revisiting = null
      this.active.delete(id)
      const after = this.tickets.get(id)
      if (after && !isLive(after)) await this.finalize(id)
      this.pump()
    }
  }

  async dismiss(id: string): Promise<void> { await this.transition(id, ['suggested'], { status: 'dismissed' }); await this.finalize(id) }

  /**
   * 终止开着的工单：记为已终止，取消正在跑的一轮，放手并归档会话、收尾 worktree。执行器正驱动它时由那一轮跑完后收尾
   * （`run` 的 finally），否则当场收尾。有没应用的改动时不结束、报 {@link Unapplied}：页面提示会一并删除，用户确认后走 `discard`。
   */
  async terminate(id: string): Promise<void> {
    const ticket = this.tickets.get(id)
    if (ticket && isLive(ticket) && await this.hasUnapplied(ticket)) throw new Unapplied()
    await this.end(id, false)
  }

  /** 用户确认过：结束工单，没应用的改动一并删除。 */
  async discard(id: string): Promise<void> { await this.end(id, true) }

  private async end(id: string, discard: boolean): Promise<void> {
    await this.transition(id, ['suggested', 'queued', 'running', 'waiting', 'ready', 'blocked'], { status: 'dismissed', discard })
    clearTimeout(this.delayed.get(id))
    this.delayed.delete(id)
    await this.agents.get(id)?.then(({ agent }) => agent.cancel({ kind: 'user' }), () => {})
    if (!this.active.has(id)) await this.finalize(id)
  }

  /**
   * 恢复已结束的工单：回到等用户（有会话的回到「要你回答」、会话取消归档；没会话的建议回到建议），不自动开工，用户在会话里回复或点「执行」才接着做。
   * 有会话的之后当普通对话（`restored`）：不重建 worktree，会话回到用户的项目目录；那里是用户自己的检出，所以只由用户的话推动，
   * 结束前没交付的消息也不再交付。
   */
  async restore(id: string): Promise<void> {
    const ticket = await this.transition(id, ENDED, current => ({ status: current.sessionId ? 'waiting' : 'suggested', endedAt: null, discard: false, ...current.sessionId ? { restored: true, inbox: [] } : {} }))
    this.finishing.delete(id)
    this.stalled.delete(id)
    if (ticket.sessionId) {
      await this.home.workspaceRegistry.unarchiveSession(ticket.sessionId).catch((error: unknown) => this.home.logger.warn(`superagent: unarchive ticket ${id} failed: ${String(error)}`))
      // 等目录换好再返回：用户恢复后马上说话，会在已经没了的目录里开始
      await this.reattach(id)
    }
  }

  private async transition(id: string, from: readonly TicketStatus[], patch: Partial<Ticket> | ((ticket: Ticket) => Partial<Ticket>)): Promise<Ticket> {
    const ticket = this.tickets.get(id)
    if (!ticket || !from.includes(ticket.status)) throw new Error(`ticket ${id} cannot change from ${ticket?.status ?? 'missing'}`)
    const next = await this.update(id, patch)
    this.pump()
    return next
  }

  /** 工单结束：放手会话、归档、收尾 worktree。每个工单只做一次。 */
  private finalize(id: string): Promise<void> {
    let pending = this.finishing.get(id)
    if (!pending) this.finishing.set(id, pending = this.release(id))
    return pending
  }

  private async release(id: string): Promise<void> {
    const owned = this.agents.get(id)
    this.agents.delete(id)
    await owned?.then(agent => agent.dispose(), () => {})
    // 已结束的工单不会再动：会话归档（连同它没停的后台工作），从侧栏收走，页面上仍能只读打开
    const ticket = this.tickets.get(id)
    if (!ticket || !ENDED.includes(ticket.status)) return
    if (ticket.sessionId && !ticket.deleted) await this.archive(ticket)
    await this.cleanup(ticket)
    await this.settleKept(ticket)
    await this.erase(id)
  }

  /** 有没有没应用到别处的改动：worktree 里没提交的（子模块的改动也显示在外层），与分支上的提交；恢复过的工单没有 worktree，看当时留下的分支。 */
  private async hasUnapplied(ticket: Ticket): Promise<boolean> {
    const { worktree, repo } = ticket
    if (worktree && repo) {
      if (existsSync(worktree.path) && await isDirty(worktree.path)) return true
      return this.unapplied(await ticketBranches(repo, worktree.branch, worktree.head ?? null), worktree.branch)
    }
    for (const kept of this.kept(ticket.id)) if (await this.unapplied([kept], kept.branch)) return true
    return false
  }

  private async unapplied(branches: { repo: string; base: string | null }[], branch: string): Promise<boolean> {
    for (const { repo, base } of branches) if (await hasBranch(repo, branch) && await unmergedCommits(repo, branch, base)) return true
    return false
  }

  /**
   * 结束时收尾 worktree：没提交的改动先提交到工单分支上，拆掉 worktree（子模块先拆，`removeSubmoduleWorktrees`），
   * 外层与子模块仓库里的工单分支记进 `keptBranches`，再按 {@link settleKept} 决定删还是留。用户说了连改动一起删的不提交。
   * 失败只记日志、记录留着，下次启动再试。目录已经不在了（被手动删了）时只让 git 忘掉它。
   */
  private async cleanup(ticket: Ticket): Promise<void> {
    const { worktree, repo } = ticket
    if (!worktree || !repo) return
    const discard = ticket.discard === true
    try {
      if (existsSync(worktree.path)) {
        // 先提交子模块里的改动，外层提交时再记下子模块的新指针；拆完子模块的 worktree 再拆外层。中途失败记录留着，下次启动重试
        if (!discard) {
          await commitSubmodules(repo, worktree.path, LEFTOVER_COMMIT)
          if (await isDirty(worktree.path)) await commitAll(worktree.path, LEFTOVER_COMMIT)
        }
        await removeSubmoduleWorktrees(repo, worktree.path, worktree.branch, discard)
        await removeWorktree(repo, worktree.path)
      } else {
        await pruneWorktrees(repo).catch(() => {})
        await removeSubmoduleWorktrees(repo, worktree.path, worktree.branch).catch(() => {})
      }
      // 仓库也不在了时读不出分支：没有可收的，只清记录
      const found = existsSync(repo) ? await ticketBranches(repo, worktree.branch, worktree.head ?? null) : []
      const entries = found.map((item): KeptBranch => ({ ticketId: ticket.id, branch: worktree.branch, ...item, tip: null, expiresAt: null }))
      await patchState(this.store, current => ({ keptBranches: [...(current.keptBranches ?? []).filter(item => item.ticketId !== ticket.id), ...entries] }))
      await this.update(ticket.id, { worktree: null })
      await this.settleKept(ticket)
    } catch (error) {
      this.home.logger.warn(`superagent: clean up worktree of ticket ${ticket.id} failed: ${String(error)}`)
    }
  }

  private kept(ticketId: string): KeptBranch[] {
    return (state(this.store).keptBranches ?? []).filter(item => item.ticketId === ticketId)
  }

  /**
   * 按怎么结束的定它的分支留多久（{@link keepUntil}），当场收一次。用户删掉对话的没提示过会删改动，原来怎么定的照旧，没定过的留到应用为止。
   */
  private async settleKept(ticket: Ticket): Promise<void> {
    if (!this.kept(ticket.id).length) return
    const now = Date.now()
    const expiresAt = keepUntil(ticket, now)
    if (!ticket.deleted) {
      const tips = new Map(await Promise.all(this.kept(ticket.id).map(async item => [item.repo, await branchTip(item.repo, item.branch)] as const)))
      await patchState(this.store, current => ({ keptBranches: (current.keptBranches ?? []).map(item => item.ticketId === ticket.id ? { ...item, tip: tips.get(item.repo) ?? null, expiresAt } : item) }))
    }
    await this.collect(this.kept(ticket.id), now)
  }

  /** 每天复查留着的分支（启动后第一次心跳也查）；恢复了、又在做的工单跳过。 */
  async sweepBranches(now: number): Promise<void> {
    if (now - this.sweptAt < SWEEP_MS) return
    this.sweptAt = now
    await this.collect((state(this.store).keptBranches ?? []).filter(item => { const ticket = this.tickets.get(item.ticketId); return !ticket || !isLive(ticket) }), now)
  }

  /** 该删的删掉，连记录一起清；删不掉（如在别处检出着）的只记日志，下次复查再试。 */
  private async collect(items: KeptBranch[], now: number): Promise<void> {
    for (const item of items) {
      try {
        if (existsSync(item.repo) && await hasBranch(item.repo, item.branch)) {
          if (!expired(item, now, await branchTip(item.repo, item.branch)) && await unmergedCommits(item.repo, item.branch, item.base)) continue
          await deleteBranch(item.repo, item.branch)
        }
        await patchState(this.store, current => ({ keptBranches: (current.keptBranches ?? []).filter(other => other.repo !== item.repo || other.branch !== item.branch) }))
      } catch (error) {
        this.home.logger.warn(`superagent: delete branch ${item.branch} failed: ${String(error)}`)
      }
    }
  }

  private async archive(ticket: Ticket): Promise<void> {
    await this.home.workspaceRegistry.archiveSession(ticket.sessionId!, { stopActivity: true }).catch((error: unknown) => this.home.logger.warn(`superagent: archive ticket ${ticket.id} failed: ${String(error)}`))
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const timer of this.delayed.values()) clearTimeout(timer)
    this.delayed.clear()
    await Promise.all([...this.agents.keys()].map(id => this.release(id)))
  }
}
