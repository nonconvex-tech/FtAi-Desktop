/** 推给页面的状态：工单（带起因）与配置状态。 */
import { basename } from 'node:path'
import { excerpt } from './excerpt.ts'
import { isLive } from './routing.ts'
import { parseThread } from './sources/hosting.ts'
import { state, type Store } from './store.ts'
import type { FeedView, GitHostView, Snapshot, TicketView, TokenRequest, Trigger } from './types.ts'
import { CATCH_UP_MS, isRunning } from './feed-on.ts'

/** 已结束的工单在页面上最多带几个。 */
const ENDED_SHOWN = 50

/** 本机时区今天零点（毫秒）。 */
const startOfDay = (now: number) => { const day = new Date(now); day.setHours(0, 0, 0, 0); return day.getTime() }

export function snapshot(store: Store, hosts: readonly GitHostView[], feeds: FeedView[], now: number, tokenRequests: TokenRequest[] = [], caughtUp = false): Snapshot {
  const triggers = store.table('triggers')
  const all = [...store.table('tickets').entries()].map(([, ticket]) => ticket).filter(ticket => !ticket.deleted).sort((a, b) => b.updatedAt - a.updatedAt)
  const shown = [...all.filter(isLive), ...all.filter(ticket => !isLive(ticket)).slice(0, ENDED_SHOWN)]
  // 卡片只显示起因：只带第一条事件的这几项；正文给对话开头的摘要用，过长的留一头一尾（excerpt）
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
    return { ...ticket, origin: head ? { source: head.source, author: head.author, title: head.title, at: head.at, url: head.url, kind: head.kind, text: excerpt(head.text), git } : null }
  })
  const current = state(store), { settings, lookback, feedsOnAt, readFrom } = current
  // 首页日志：今天评估过的消息（还在等、作废的不算）与新开的工单。按事件时间；打开来源后回看读到的更早的消息（打开之前、
  // 又在 `readFrom` 之后）算在打开那一刻，否则会排到「开始关注」下面，昨天的也不算进来
  const readAt = ({ source, at }: Trigger) => at >= (readFrom[source] ?? at + 1) ? Math.max(at, feedsOnAt[source] ?? 0) : at
  const today = startOfDay(now)
  let read = 0
  let lastAt: number | null = null
  let waiting = false
  for (const [, trigger] of triggers.entries()) {
    if (trigger.status === 'pending' || trigger.status === 'evaluating' || trigger.status === 'held') waiting = true
    if (trigger.status !== 'ignored' && trigger.status !== 'routed') continue
    const at = readAt(trigger)
    if (at < today) continue
    read++
    lastAt = Math.max(lastAt ?? 0, at)
  }
  // 眼下没事：来源都读过、没有消息在等判断，也没有没结束的工单。还没读完时不能这么说
  const idle = caughtUp && isRunning(current) && !lookback && !waiting && !all.some(isLive)
  const picked = all.filter(ticket => ticket.createdAt >= today).length
  return { tickets, ...tokenRequests.length ? { tokenRequests } : {},
    setup: { repos: settings.repos.map(repo => basename(repo.path)), hosts, platforms: current.platforms, reposPending: current.knownRepos === null, mode: settings.mode, feeds, settings, running: isRunning(current), today: { read, lastAt, picked }, idle, lookback: !lookback ? null : lookback.feeds?.length || (lookback.heldBefore ?? 0) - lookback.since >= CATCH_UP_MS ? 'day' : 'closed' },
  }
}
