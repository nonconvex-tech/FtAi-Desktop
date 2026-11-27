/** 推给页面的状态：工单（带起因）与配置状态。 */
import { basename } from 'node:path'
import { isLive } from './routing.ts'
import { parseThread } from './sources/hosting.ts'
import { state, type Store } from './store.ts'
import type { FeedView, GitHostView, Snapshot, TicketView } from './types.ts'

/** 已结束的工单在页面上最多带几个。 */
const ENDED_SHOWN = 50

export function snapshot(store: Store, hosts: GitHostView[], feeds: FeedView[], inbox: string): Snapshot {
  const triggers = store.table('triggers')
  const all = [...store.table('tickets').entries()].map(([, ticket]) => ticket).sort((a, b) => b.updatedAt - a.updatedAt)
  const shown = [...all.filter(isLive), ...all.filter(ticket => !isLive(ticket)).slice(0, ENDED_SHOWN)]
  // 卡片只显示起因：只带第一条事件的这几项，正文不推给页面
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
    return { ...ticket, origin: head ? { source: head.source, author: head.author, title: head.title, at: head.at, url: head.url, kind: head.kind, git } : null }
  })
  const { settings } = state(store)
  return { tickets,
    setup: { repos: settings.repos.map(repo => basename(repo.path)), hosts, mode: settings.mode, inbox, feeds },
  }
}
