/**
 * 工单的 worktree 与分支什么时候收、收了之后怎么接着用。工单没有「结束」，按多久没有互动来收：
 * 3 天拆 worktree（没提交的改动先提交到工单分支上），没有改动或已合并的分支每天检查、发现就删，没合并的一直留着，直到用户删掉对话、项目或来源（确认框里提示过才算，没提示过的见 {@link TicketBranches.retire}），或在设置页清理（{@link TicketBranches.leftovers}）。
 * 收了之后又有互动时在原来的路径上重建（{@link TicketBranches.ensure}）。留着的分支记在存储的 `keptBranches` 里。git 命令本身在 `git.ts`。
 */
import { existsSync } from 'node:fs'
import { attachWorktree, commitAll, commitSubmodules, currentBranch, deleteBranch, hasBranch, hasConflicts, isDirty, pruneWorktrees, removeSubmoduleWorktrees, removeWorktree, ticketBranches, unmergedCommits } from './git.ts'
import { lastActive } from './routing.ts'
import { patchState, state, type KeptBranch, type Store } from './store.ts'
import type { LeftoverBranch, Ticket } from './types.ts'

const DAY_MS = 24 * 3600_000
/** 多久没有互动就拆 worktree（产品约束）。 */
export const WORKTREE_KEEP_MS = 3 * DAY_MS
/** 拆 worktree 时里面还有没提交的改动：先提交到工单分支上。 */
const LEFTOVER_COMMIT = 'superagent: uncommitted work when the worktree was cleaned up'

export class TicketBranches {
  /** 上次复查留着的分支的时间；每次启动重新算。 */
  private sweptAt = 0

  constructor(private readonly store: Store, private readonly warn: (message: string) => void) {}

  /** 有没有没合并到别处的改动：worktree 里没提交的（子模块的改动也显示在外层），与分支上的提交。 */
  async hasUnapplied(ticket: Ticket): Promise<boolean> {
    const { worktree, repo } = ticket
    if (worktree && repo && existsSync(repo)) {
      if (existsSync(worktree.path) && await isDirty(worktree.path)) return true
      if (await this.unapplied(await ticketBranches(repo, worktree.branch, worktree.head ?? null), worktree.branch)) return true
    }
    for (const kept of this.kept(ticket.id)) if (existsSync(kept.repo) && await this.unapplied([kept], kept.branch)) return true
    return false
  }

  private async unapplied(branches: { repo: string; base: string | null }[], branch: string): Promise<boolean> {
    for (const { repo, base } of branches) if (await hasBranch(repo, branch) && await unmergedCommits(repo, branch, base)) return true
    return false
  }

  /**
   * 拆掉一张工单的 worktree，外层与子模块仓库里的工单分支记进 `keptBranches`。没提交的改动先提交，不会丢；
   * 没有改动、已合并的分支当场就删。失败只记日志，下一次再试。
   * 不在任何分支上时（多半是变基遇到冲突停在半路）先不拆：提交了也没有分支记着，拆掉就找不回来，做到一半的变基也接不上。
   * 有没解决的冲突时（合并停在半路）也不拆：提交会把冲突标记当成改动记进去。每分钟都会来看，不记日志。
   */
  async cleanup(ticket: Ticket): Promise<void> {
    const { worktree, repo } = ticket
    if (!worktree || !repo || !existsSync(worktree.path)) return
    try {
      if (await currentBranch(worktree.path) === null || await hasConflicts(repo, worktree.path)) return
      // 先提交子模块里的改动，外层提交时再记下子模块的新指针；拆完子模块的 worktree 再拆外层。中途失败下一次接着来
      await commitSubmodules(repo, worktree.path, LEFTOVER_COMMIT)
      if (await isDirty(worktree.path)) await commitAll(worktree.path, LEFTOVER_COMMIT)
      await removeSubmoduleWorktrees(repo, worktree.path, worktree.branch)
      await removeWorktree(repo, worktree.path)
      await this.keep(ticket)
    } catch (error) {
      this.warn(`superagent: clean up worktree of ticket ${ticket.id} failed: ${String(error)}`)
    }
  }

  /** 记下工单留着的分支，没有改动、已合并的当场就删。 */
  private async keep({ id, title, worktree, repo }: Ticket): Promise<void> {
    if (!worktree || !repo) return
    const entries = (await ticketBranches(repo, worktree.branch, worktree.head ?? null)).map((item): KeptBranch => ({ ticketId: id, branch: worktree.branch, title, ...item }))
    await patchState(this.store, current => ({ keptBranches: [...(current.keptBranches ?? []).filter(item => item.ticketId !== id), ...entries] }))
    await this.collect(entries)
  }

  /**
   * 工单要删、但用户没见过「没合并的改动也会删」的提示：拆掉 worktree，没合并的分支留给用户在设置页清理。
   * worktree 拆不掉（如变基停在半路）就抛错，工单的记录留着下次再试，不能让里面的改动没人管。
   */
  async retire(ticket: Ticket): Promise<void> {
    const { worktree, repo } = ticket
    if (!worktree || !repo || !existsSync(repo)) return
    await this.cleanup(ticket)
    if (existsSync(worktree.path)) throw new Error(`worktree ${worktree.path} still has work that could not be put on its branch`)
    // worktree 早就拆了、或被用户删了的也在这里记下（补上标题）
    await pruneWorktrees(repo)
    await this.keep(ticket)
  }

  kept(ticketId: string): KeptBranch[] {
    return (state(this.store).keptBranches ?? []).filter(item => item.ticketId === ticketId)
  }

  /**
   * 保证工单的 worktree 在：拆掉了（或被用户删了）就在原来的路径上从工单分支重建，分支也没了就从原来的起点新开一个同名分支。
   * 返回做了什么：`fresh` 时原来的提交不在这个分支上了（已合并，或被用户删了），要告诉模型。
   */
  async ensure(ticket: Ticket): Promise<'present' | 'restored' | 'fresh'> {
    const { worktree, repo } = ticket
    if (!worktree || !repo || existsSync(worktree.path)) return 'present'
    await pruneWorktrees(repo)
    const restored = await attachWorktree(repo, worktree.path, worktree.branch, worktree.base)
    await this.reuse(ticket.id)
    return restored ? 'restored' : 'fresh'
  }

  /** 工单又用起了它的分支：不再复查。 */
  async reuse(ticketId: string): Promise<void> {
    if (this.kept(ticketId).length) await patchState(this.store, current => ({ keptBranches: (current.keptBranches ?? []).filter(item => item.ticketId !== ticketId) }))
  }

  /** 连没合并的改动一起删：移除项目、来源，或用户删掉对话。仓库已经不在了时没有可删的。失败抛给调用方。 */
  async discard(ticket: Ticket): Promise<void> {
    const { worktree, repo } = ticket
    const found = this.kept(ticket.id).map(({ repo: at, branch }) => ({ repo: at, branch }))
    if (worktree && repo && existsSync(repo)) {
      await removeSubmoduleWorktrees(repo, worktree.path, worktree.branch, true)
      if (existsSync(worktree.path)) await removeWorktree(repo, worktree.path)
      else await pruneWorktrees(repo)
      for (const item of await ticketBranches(repo, worktree.branch, null)) found.push({ repo: item.repo, branch: worktree.branch })
    }
    // 用户正在自己的检出里用着这个分支时 git 不让删：留给用户，不挡着删工单
    for (const { repo: at, branch } of found) {
      if (existsSync(at) && await hasBranch(at, branch)) await deleteBranch(at, branch).catch((error: unknown) => { this.warn(`superagent: delete branch ${branch} failed: ${String(error)}`) })
    }
    await this.reuse(ticket.id)
  }

  /**
   * 可以清理的：worktree 已经拆了、对话也归档了（`archived`）、还没合并的，每件事项一条，最近互动的在前。对话还在左侧栏的用户可能还要处理，不列；
   * 只认自己记过的，不按分支前缀去找，免得碰到用户自己建的。
   */
  async leftovers(archived: ReadonlySet<string>): Promise<LeftoverBranch[]> {
    // 一件事项有几个仓库的分支时按外层仓库列：它记在最前面
    const items = new Map((state(this.store).keptBranches ?? []).toReversed().map(item => [item.ticketId, item]))
    const found = await Promise.all([...items.values()].map(async ({ ticketId, repo, branch, title }): Promise<LeftoverBranch | null> => {
      const ticket = this.store.table('tickets').get(ticketId)
      if (ticket?.deleted || (ticket?.worktree && existsSync(ticket.worktree.path)) || (ticket?.sessionId && !archived.has(ticket.sessionId))) return null
      const kept = this.kept(ticketId).filter(item => existsSync(item.repo))
      // 一个仓库读不出来时照样列出其余的；读不出来的这件也列，删不掉会报出来
      if (!(await Promise.all(kept.map(item => this.unapplied([item], item.branch).catch(() => true)))).includes(true)) return null
      return { ticketId, title: ticket?.title ?? title ?? branch, repo: ticket?.repo ?? repo, activeAt: ticket ? lastActive(ticket) : null }
    }))
    return found.filter(item => item !== null).sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0))
  }

  /** 用户要清理一件事项的分支，没合并的也删；事项与对话不动。列出之后又做起来了的、在别处检出着的不删，返回 false。 */
  async clear(ticketId: string): Promise<boolean> {
    const worktree = this.store.table('tickets').get(ticketId)?.worktree
    if (worktree && existsSync(worktree.path)) return false
    let cleared = true
    for (const item of this.kept(ticketId)) {
      try {
        if (existsSync(item.repo) && await hasBranch(item.repo, item.branch)) await deleteBranch(item.repo, item.branch)
        await this.forget(item)
      } catch (error) {
        this.warn(`superagent: delete branch ${item.branch} failed: ${String(error)}`)
        cleared = false
      }
    }
    return cleared
  }

  private async forget(item: KeptBranch): Promise<void> {
    await patchState(this.store, current => ({ keptBranches: (current.keptBranches ?? []).filter(other => other.repo !== item.repo || other.branch !== item.branch) }))
  }

  /** 每天复查留着的分支（启动后第一次也查）。 */
  async sweep(now: number): Promise<void> {
    if (now - this.sweptAt < DAY_MS) return
    this.sweptAt = now
    await this.collect(state(this.store).keptBranches ?? [])
  }

  /** 该删的删掉，连记录一起清；删不掉（如在别处检出着）的只记日志，下次复查再试。 */
  private async collect(items: KeptBranch[]): Promise<void> {
    for (const item of items) {
      try {
        if (existsSync(item.repo) && await hasBranch(item.repo, item.branch)) {
          if (await unmergedCommits(item.repo, item.branch, item.base)) continue
          await deleteBranch(item.repo, item.branch)
        }
        await this.forget(item)
      } catch (error) {
        this.warn(`superagent: delete branch ${item.branch} failed: ${String(error)}`)
      }
    }
  }
}
