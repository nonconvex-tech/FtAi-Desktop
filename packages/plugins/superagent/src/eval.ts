/**
 * 评估：一个常驻、不列出的主会话串行研判候选事件（参考开源版的 orchestrator）。
 *
 * - 一次只跑一批，一批只含一个线程：本地准入之后挑一个线程（有高优先级事件的线程先，同档按最早事件的时间）、最多 30 个候选送进主会话，
 *   其余线程与跑着的时候新来的排进下一批（同一线程因此一次只评估一批）。
 * - 每批 120 秒：超时取消这一轮、候选重新排队；同一个事件连续 3 批没有去向记为未完成，只记日志，页面不提示。
 * - 主会话只有白名单里的工具（`tools.restrict`）：Git 的只读读取、记录去向、读记忆（不能写），与开着的来源声明的工具；权限预设设为只读。
 *   白名单防的是事件正文里的注入：只读权限拦不住「读本机文件 + 联网」把东西带出去。来源的工具变了时放手旧会话、续上同一个会话重设白名单；
 *   白名单在会话打开时定，这一批里用户关掉的来源由关口按调用时的开关拒绝，它的事件在记录去向时直接记为忽略。
 *   会话 id 记在存储里，重启后续上。
 *   会话变长时由 Agent 核心在每步开始前按上下文压力自动压缩，这里不另外压缩。
 */
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from 'cordis'
import { createUserMessage, type OwnedAgent } from '@ftai/plugin-sdk/host'
import { assessorPrompt, batchInput, type SourceHint } from './prompts.ts'
import { admit, applyRoute, liveTickets, recentEnded } from './routing.ts'
import type { HostClient } from './sources/hosting.ts'
import { patchState, state, type Store } from './store.ts'
import { gitReadTool, routeTool, sourceOffGuard } from './tools.ts'
import { agentOptions, modelOf } from './models.ts'
import type { ModelChoice } from './types.ts'
import { isRunning } from './feed-on.ts'

export const EVAL_TIMEOUT_MS = 120_000
export const MAX_TIMEOUTS = 3
/** 主会话起不来（宿主报错）时隔多久再试。 */
export const RETRY_MS = 60_000
const BATCH_LIMIT = 30
/** 主会话总有的工具；读来源的工具（含 Git 的）由开着的来源声明，另外加上。 */
// 记忆只给读（账号记忆里用户说过要管、不要管的事）：事件正文不可信，不能让它写进记忆
const ASSESSOR_TOOLS = ['superagent_route', 'memory_read']

export interface EvaluatorDeps {
  git(host: string): Promise<HostClient | null>
  /** 开着的来源声明的工具（排好序）。 */
  feedTools(): string[]
  /** 关着的来源声明的工具：调用时拒绝（白名单在会话打开时定，这一批里用户关掉的来源靠它拦）。 */
  blockedTools(): Set<string>
  /** 开着的来源怎么读上下文。 */
  hints(): SourceHint[]
  /**
   * 给模型看、开工单时可选的本地仓库：路径 → 项目路径（认不出远程时为空串）。
   * 不止勾选的：勾选只决定读哪些仓库的 Git 事件，别的来源（如聊天）提到的代码任务也要能落到用户应用里的任一仓库。
   */
  repos(): Promise<Map<string, string>>
  /** 用户应用里不是 Git 仓库的项目：路径 → 名字。只给模型判断本机有没有相关内容。 */
  projects(): Promise<Map<string, string>>
  /** 记录变了（事件的去向、新工单）。 */
  changed(): void
}

export class Evaluator {
  private running = false
  private again = false
  private owned: Promise<OwnedAgent> | null = null
  private ownedModel = ''
  /** 正在主会话里的这一批：`superagent_route` 只认它们。 */
  private batch: ReadonlySet<string> = new Set()
  private disposed = false
  private retry: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly home: Context, private readonly store: Store, private readonly deps: EvaluatorDeps, private readonly timeoutMs = EVAL_TIMEOUT_MS) {}

  /** 有新事件或去向可能变了：没在跑时开始跑，在跑时跑完再来一轮。 */
  kick(): void {
    if (this.disposed || !isRunning(state(this.store))) return
    if (this.running) { this.again = true; return }
    this.running = true
    void this.loop().catch((error: unknown) => this.home.logger.warn(`superagent: assessment failed: ${String(error)}`)).finally(() => { this.running = false })
  }

  /** 暂停时撤销本批的路由资格。迟到的结果不落单，未决事件留到重新开启，不计超时。 */
  pause(): void {
    clearTimeout(this.retry)
    this.again = false
    if (!this.batch.size) return
    this.batch = new Set()
    void this.owned?.then(({ agent }) => agent.cancel({ kind: 'user' })).catch(() => {})
  }

  /** 放手主会话；下一批按当时的设置续上（如换了评估模型）。 */
  async reset(): Promise<void> {
    const owned = this.owned
    this.owned = null
    await owned?.then(agent => agent.dispose(), () => {})
  }

  async dispose(): Promise<void> {
    this.disposed = true
    clearTimeout(this.retry)
    await this.reset()
  }

  private async loop(): Promise<void> {
    // 上次没跑完就退出（宿主重启、插件停用）的批次：重新排队
    for (const [id, trigger] of this.store.table('triggers').entries()) {
      if (trigger.status === 'evaluating') await this.store.table('triggers').put(id, { ...trigger, status: 'pending' })
    }
    do {
      this.again = false
      while (!this.disposed && await this.runBatch()) { /* 一批接一批，直到没有候选 */ }
    } while (this.again && !this.disposed)
  }

  /** 跑一批；没有候选时返回 false。 */
  private async runBatch(): Promise<boolean> {
    const triggers = this.store.table('triggers')
    const candidates = await admit(this.store, Date.now(), BATCH_LIMIT)
    this.deps.changed()
    if (!candidates.length || !isRunning(state(this.store))) return false
    const batch = new Set(candidates.map(trigger => trigger.id))
    this.batch = batch
    for (const trigger of candidates) await triggers.put(trigger.id, { ...trigger, status: 'evaluating' })
    const paused = () => this.batch !== batch || !isRunning(state(this.store)) || this.disposed
    const assess = async () => {
      if (paused()) return
      const { agent } = await this.session()
      // 前情：这一批（一个线程）同一线程或同一来源最近结束的工单
      const { thread, source } = candidates[0]!
      const ended = recentEnded(this.store, Date.now(), record => record.threads.includes(thread) || record.source === source)
      const text = batchInput(candidates, liveTickets(this.store), await this.deps.repos(), await this.deps.projects(), ended)
      if (paused()) return
      await agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'superagent-batch' } }))
      const timer = new AbortController()
      const finished = await Promise.race([agent.whenIdle().then(() => true), sleep(this.timeoutMs, false, { signal: timer.signal })])
      timer.abort()
      if (!finished) await agent.cancel({ kind: 'hook', reason: 'superagent-timeout' }).catch(() => {})
    }
    let failed = false
    try {
      await assess()
    } catch (error) {
      this.home.logger.warn(`superagent: assessment batch failed: ${String(error)}`)
      // 会话坏了（如被删掉）：下一批重新建
      await this.reset()
      failed = true
    }
    const interrupted = paused()
    this.batch = new Set()
    // 没给去向的重新排队。超时（模型没给去向）连续 3 次记为未完成；会话起不来不怪这批事件，不计次，隔一会儿再试，不空转
    for (const trigger of candidates) {
      const current = triggers.get(trigger.id)
      if (current?.status !== 'evaluating') continue
      const timeouts = failed || interrupted ? current.timeouts : current.timeouts + 1
      const unfinished = timeouts >= MAX_TIMEOUTS
      // 不写正文：日志只给排查用的 id 与线程，原消息去存储里按 id 查
      if (unfinished) this.home.logger.warn(`superagent: trigger ${trigger.id} (${trigger.thread}) got no route in ${String(timeouts)} batches; giving up`)
      await triggers.put(trigger.id, { ...current, timeouts, status: unfinished ? 'unfinished' : 'pending' })
    }
    this.deps.changed()
    if (interrupted) return false
    if (failed) {
      clearTimeout(this.retry)
      this.retry = setTimeout(() => { this.retry = undefined; this.kick() }, RETRY_MS)
      this.again = false
      return false
    }
    return true
  }

  /** 主会话；要用的模型变了（用户换了评估模型，或开发者改了默认）或来源声明的工具变了时放手旧的，按新的续上。 */
  private async session(): Promise<OwnedAgent> {
    const choice = await modelOf(this.home, state(this.store).settings.evalModel, 'assess')
    const tools = this.deps.feedTools()
    const model = JSON.stringify([choice, tools])
    // 必须等旧会话完全放手后再按同一 sessionId 续上，避免旧 dispose 与新 resume 并发竞态
    if (this.owned && model !== this.ownedModel) await this.reset()
    if (!this.owned) {
      this.ownedModel = model
      const pending = this.open(choice, tools)
      this.owned = pending
      pending.catch(() => { if (this.owned === pending) this.owned = null })
    }
    return this.owned
  }

  private async open(choice: ModelChoice | null, feedTools: string[]): Promise<OwnedAgent> {
    const options = agentOptions(choice)
    const setup = (agentCtx: Context) => {
      agentCtx.tools.register(routeTool(async decisions => {
        const repos = [...(await this.deps.repos()).keys()].map(path => ({ path }))
        const results = await applyRoute(this.store, state(this.store).settings, this.batch, decisions, Date.now(), repos)
        this.deps.changed()
        return results
      }))
      // 白名单只收全局工具，注册在会话上的一直看得见：Git 开着（声明了这个工具）时才注册。来源的工具变了会重开会话
      const gitRead = gitReadTool(this.deps.git)
      if (feedTools.includes(gitRead.name)) agentCtx.tools.register(gitRead)
      agentCtx.tools.restrict({ allow: [...ASSESSOR_TOOLS, ...feedTools] })
      agentCtx.tools.guard(execution => sourceOffGuard(this.deps.blockedTools(), execution.name), { failClosed: true })
      agentCtx.systemPrompt.section({ name: 'superagent-assessor', order: 900, text: async () => assessorPrompt(this.deps.hints(), state(this.store).locale, await agentCtx.tools.get('memory_read') !== undefined) })
    }
    const id = state(this.store).mainSessionId
    if (id) {
      try {
        return await this.home.agents.resume({ resumeSessionId: id, ...options ? { agentOptions: options } : {}, setup })
      } catch (error) {
        this.home.logger.warn(`superagent: resume assessment session failed, starting a new one: ${String(error)}`)
      }
    }
    const owned = await this.home.agents.create({ listed: false, ...options ? { agentOptions: options } : {}, setup })
    await patchState(this.store, { mainSessionId: owned.agent.id })
    await this.home.permissionPresets.set(owned.agent.id, 'read-only').catch((error: unknown) => this.home.logger.warn(`superagent: read-only preset failed: ${String(error)}`))
    return owned
  }
}
