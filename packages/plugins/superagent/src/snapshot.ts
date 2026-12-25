/** 推给页面的状态：工单（带起因）与配置状态。 */
import { basename } from 'node:path'
import { isLive } from './routing.ts'
import { parseThread } from './sources/hosting.ts'
import { state, type Store } from './store.ts'
import type { FeedView, GitHostView, Snapshot, TicketView, TokenRequest } from './types.ts'
import { CATCH_UP_MS, isRunning } from './feed-on.ts'

/** 已结束的工单在页面上最多带几个。 */
const ENDED_SHOWN = 50

/** 本机时区今天零点（毫秒）。 */
const startOfDay = (now: number) => { const day = new Date(now); day.setHours(0, 0, 0, 0); return day.getTime() }

/** 页面上起因正文最多带多少字：摘要里先折叠成几行，展开看全文；更长的去来源里看。 */
export const ORIGIN_TEXT_MAX = 2000

export function snapshot(store: Store, hosts: GitHostView[], feeds: FeedView[], now: number, tokenRequests: TokenRequest[] = []): Snapshot {
  const triggers = store.table('triggers')
  const all = [...store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => !ticket.deleted).sort((a, b) => b.updatedAt - a.updatedAt)
  const shown = [...all.filter(isLive), ...all.filter(ticket => !isLive(ticket)).slice(0, ENDED_SHOWN)]
  // 卡片只显示起因：只带第一条事件的这几项；正文给对话开头的摘要用，截到 ORIGIN_TEXT_MAX 字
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
    return { ...ticket, origin: head ? { source: head.source, author: head.author, title: head.title, at: head.at, url: head.url, kind: head.kind, text: head.text.slice(0, ORIGIN_TEXT_MAX), git } : null }
  })
  const current = state(store), { settings, lookback } = current
  // 首页日志：今天评估过的消息（按事件时间；还在等、作废的不算）与新开的工单
  const today = startOfDay(now)
  let read = 0
  let lastAt: number | null = null
  for (const [, trigger] of triggers.entries()) {
    if (trigger.at < today || (trigger.status !== 'ignored' && trigger.status !== 'routed')) continue
    read++
    lastAt = Math.max(lastAt ?? 0, trigger.at)
  }
  const picked = all.filter(ticket => ticket.createdAt >= today).length
  return { tickets, ...tokenRequests.length ? { tokenRequests } : {},
    setup: { repos: settings.repos.map(repo => basename(repo.path)), hosts, mode: settings.mode, feeds, settings, running: isRunning(current), today: { read, lastAt, picked }, lookback: !lookback ? null : lookback.feeds?.length || (lookback.heldBefore ?? 0) - lookback.since >= CATCH_UP_MS ? 'day' : 'closed' },
  }
}
