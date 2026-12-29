/** 推给页面的状态：工单（带起因）与配置状态。 */
import { basename } from 'node:path'
import { isHandled, lastActive } from './routing.ts'
import { parseThread } from './sources/hosting.ts'
import { state, type Store } from './store.ts'
import type { ChatView, FeedView, GitHostView, Snapshot, TicketView, TokenRequest } from './types.ts'
import { isRunning } from './feed-on.ts'
import { lookbackKind, reviewView } from './lookback.ts'

/** 「已处理」的工单在页面上最多带几个（产品约束）。 */
const HANDLED_SHOWN = 200

export function snapshot(store: Store, hosts: readonly GitHostView[], feeds: FeedView[], chat: ChatView, step: (ticketId: string) => string | null, tokenRequests: TokenRequest[] = []): Snapshot {
  const triggers = store.table('triggers')
  const all = [...store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => !ticket.deleted).sort((a, b) => lastActive(b) - lastActive(a))
  const handled = all.filter(isHandled)
  const shown = [...all.filter(ticket => !isHandled(ticket)), ...handled.slice(0, HANDLED_SHOWN)]
  // 卡片只显示起因：只带第一条事件的这几项，正文不显示，不带
  const tickets: TicketView[] = shown.map(ticket => {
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
  return { tickets, handled: handled.length, chat, ...tokenRequests.length ? { tokenRequests } : {},
    setup: { repos: settings.repos.map(repo => basename(repo.path)), hosts, platforms: current.platforms, reposPending: current.knownRepos === null, mode: settings.mode, feeds, settings, running: isRunning(current), lookback: lookback && lookbackKind(lookback), review: reviewView(store, feeds, chat.used) },
  }
}
