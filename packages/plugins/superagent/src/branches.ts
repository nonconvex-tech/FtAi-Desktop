/**
 * 工单结束后的 worktree 与分支：没提交的改动先提交到工单分支上、拆掉 worktree，分支按怎么结束的定留多久（{@link keepUntil}），
 * 每天复查一次，应用了或到期的删掉。留着的分支记在存储的 `keptBranches` 里。git 命令本身在 `git.ts`。
 */
import { existsSync } from 'node:fs'
import { branchTip, commitAll, commitSubmodules, deleteBranch, hasBranch, isDirty, pruneWorktrees, removeSubmoduleWorktrees, removeWorktree, ticketBranches, unmergedCommits } from './git.ts'
import { ENDED_KEEP_MS, isLive } from './routing.ts'
import { patchState, state, type KeptBranch, type Store } from './store.ts'
import type { Ticket } from './types.ts'

/** 留着的分支多久复查一次。 */
const SWEEP_MS = 24 * 3600_000
/** 结束时 worktree 里还有没提交的改动：先提交到工单分支上再收尾。 */
const LEFTOVER_COMMIT = 'superagent: uncommitted work when the ticket ended'

/** 结束的工单，没应用的分支留到什么时候：用户确认连改动一起删的马上删；完成的留到应用为止（null，用户可能自己合）；其余（助理自己判断无需处理）留 7 天，防它判断错。 */
export function keepUntil(ticket: Pick<Ticket, 'status' | 'discard' | 'endedAt'>, now: number): number | null {
  return ticket.discard ? now : ticket.status === 'done' ? null : (ticket.endedAt ?? now) + ENDED_KEEP_MS
}

/** 留着的分支到期了没有，到期的没应用也删。`tip` 是它此刻指向的提交：结束后有人在上面接着提交了的不按期限删。 */
export function expired(item: Pick<KeptBranch, 'tip' | 'expiresAt'>, now: number, tip: string | null): boolean {
  return item.expiresAt !== null && now >= item.expiresAt && tip === item.tip
}

export class TicketBranches {
  /** 上次复查留着的分支的时间；每次启动重新算。 */
  private sweptAt = 0

  /** @param release - worktree 拆掉了：清掉工单上的记录。 */
  constructor(private readonly store: Store, private readonly warn: (message: string) => void, private readonly release: (ticketId: string) => Promise<void>) {}

  /** 有没有没应用到别处的改动：worktree 里没提交的（子模块的改动也显示在外层），与分支上的提交；恢复过的工单没有 worktree，看当时留下的分支。 */
  async hasUnapplied(ticket: Ticket): Promise<boolean> {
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
   * 外层与子模块仓库里的工单分支记进 `keptBranches`，再按 {@link settle} 决定删还是留。用户说了连改动一起删的不提交。
   * 失败只记日志、记录留着，下次启动再试。目录已经不在了（被手动删了）时只让 git 忘掉它。
   */
  async cleanup(ticket: Ticket): Promise<void> {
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
      await this.release(ticket.id)
      await this.settle(ticket)
    } catch (error) {
      this.warn(`superagent: clean up worktree of ticket ${ticket.id} failed: ${String(error)}`)
    }
  }

  kept(ticketId: string): KeptBranch[] {
    return (state(this.store).keptBranches ?? []).filter(item => item.ticketId === ticketId)
  }

  /**
   * 按怎么结束的定它的分支留多久（{@link keepUntil}），当场收一次。用户删掉对话的没提示过会删改动，原来怎么定的照旧，没定过的留到应用为止。
   */
  async settle(ticket: Ticket): Promise<void> {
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
  async sweep(now: number): Promise<void> {
    if (now - this.sweptAt < SWEEP_MS) return
    this.sweptAt = now
    await this.collect((state(this.store).keptBranches ?? []).filter(item => { const ticket = this.store.table('tickets').get(item.ticketId); return !ticket || !isLive(ticket) }), now)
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
        this.warn(`superagent: delete branch ${item.branch} failed: ${String(error)}`)
      }
    }
  }
}
