/** 推给页面的状态：工单（带起因）与配置状态。 */
import { basename } from 'node:path'
import { lastActive } from './routing.ts'
import { parseThread } from './sources/hosting.ts'
import { state, type Store } from './store.ts'
import type { ChatView, FeedView, GitHostView, Snapshot, SnapshotUpdate, TicketView, TokenRequest } from './types.ts'
import { isRunning } from './feed-on.ts'
import { lookbackKind, reviewView } from './lookback.ts'

/**
 * 给一条状态流用：第一次带全部工单，之后只带新增、改动与删除的，其余各项每次都带。工单会越攒越多，每次都推全部会越来越慢。
 * 流按序送达，断开后重开是新的一条，又从全部开始，所以不会漏。
 */
export function changesOnly(): (full: Snapshot) => SnapshotUpdate {
  let sent: Map<string, string> | null = null
  return full => {
    const before = sent, now = new Map(full.tickets.map(ticket => [ticket.id, JSON.stringify(ticket)]))
    sent = now
    if (!before) return full
    return { ...full, tickets: full.tickets.filter(ticket => before.get(ticket.id) !== now.get(ticket.id)), removed: [...before.keys()].filter(id => !now.has(id)) }
  }
}

export function snapshot(store: Store, hosts: readonly GitHostView[], feeds: FeedView[], chat: ChatView, step: (ticketId: string) => string | null, tokenRequests: TokenRequest[] = []): Snapshot {
  const triggers = store.table('triggers')
  const all = [...store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => !ticket.deleted).sort((a, b) => lastActive(b) - lastActive(a))
  // 卡片只显示起因：只带第一条事件的这几项，正文不显示，不带
  const tickets: TicketView[] = all.map(ticket => {
    const head = ticket.triggerIds.map(id => triggers.get(id)).find(item => item !== undefined)
    const thread = head?.source === 'git' ? parseThread(head.thread) : null
    // GitHub 的 Issue 与 PR 共用编号，链接文字都写 #；评论之外的事件 GitLab 叫待办、GitHub 叫通知
    const github = thread && hosts.find(host => host.host === thread.host)?.platform === 'github'
    const git = thread && head ? {
      ref: `${thread.project}${thread.mr && !github ? '!' : '#'}${thread.iid}`,
      target: thread.mr ? github ? 'pr' as const : 'mr' as const : 'issue' as const,
      kind: /:(note|comment|review-comment|review):\d+$/.test(head.id) ? 'comment' as const : github ? 'notification' as const : 'todo' as const,
    } : null
    const { request: _request, log: _log, news: _news, toldAt: _toldAt, ...shownTicket } = ticket
    return { ...shownTicket, activeAt: lastActive(ticket), step: step(ticket.id), origin: head ? { source: head.source, author: head.author, title: head.title, at: head.at, url: head.url, kind: head.kind, git } : null }
  })
  const current = state(store), { settings, lookback } = current
  return { tickets, chat, ...tokenRequests.length ? { tokenRequests } : {},
    setup: { repos: settings.repos.map(repo => basename(repo.path)), hosts, platforms: current.platforms, reposPending: current.knownRepos === null, mode: settings.mode, feeds, settings, running: isRunning(current), lookback: lookback && lookbackKind(lookback), review: reviewView(store, feeds, chat.used) },
  }
}
