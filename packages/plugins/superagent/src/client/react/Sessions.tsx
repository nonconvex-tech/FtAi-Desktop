/**
 * 工单会话在页面之外的两个入口：首页侧栏里会话行上的主动助理图标（工单会话照常排在它的项目或「对话」里，点开在首页打开），
 * 与在首页打开工单会话时聊天标题栏前的「← 主动助理 /」。都只按宿主推来的工单清单认会话；清单里没有的会话（更早结束的）不认领。
 */
import { useEffect, useSyncExternalStore } from 'react'
import type { FeatureSessionMark, MessageScope } from '@ftai/plugin-sdk/features'
import { Button, useFeatureActions, useMessages, useWorkspace } from '@ftai/plugin-sdk/app'
import { IconArrowLeft, IconRadar } from '@tabler/icons-react'
import type { TicketView } from '../../types.ts'
import { FEATURE_ID } from './Settings.tsx'
import type { Runtime } from './runtime.ts'

const ticketOf = (runtime: Runtime, sessionId: string | null): TicketView | undefined =>
  sessionId ? runtime.getSnapshot().snapshot?.tickets.find(ticket => ticket.sessionId === sessionId) : undefined

/** 侧栏行上的标记：主动助理建的会话空闲时带雷达图标（同已安排对话的时钟）。清单变了由运行时 invalidate。 */
export function createSessionMark(runtime: Runtime, messages: MessageScope): FeatureSessionMark {
  return {
    marks: sessionId => !!ticketOf(runtime, sessionId),
    icon: IconRadar,
    label: () => messages.t('sessions.mark'),
    // 没涉及代码的，只说事项
    deleteNotice: ids => messages.t(ids.some(id => { const ticket = ticketOf(runtime, id); return ticket?.worktree && ticket.repo }) ? 'sessions.deleteCodeNotice' : 'sessions.deleteNotice'),
    deleting: async ids => { await runtime.getSnapshot().host?.confirmDeletion([...ids]) },
  }
}

export function createChatHeader(runtime: Runtime, messages: MessageScope) {
  return function SuperagentChatHeader() {
    const { t } = useMessages(messages)
    const { sessionId } = useWorkspace()
    useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    const actions = useFeatureActions(FEATURE_ID)
    const ticket = ticketOf(runtime, sessionId), viewing = ticket?.id
    // 开着期间处理完了也不归档：应用会把归档了的当前对话换成新对话，用户看不到最后的回复
    useEffect(() => {
      if (!viewing) return
      runtime.watch(viewing)
      return () => runtime.watch(null)
    }, [viewing])
    if (!ticket) return null
    // 标题由应用画在插槽后面：这里是「← 主动助理 /」，读起来是工单标题的上一级；点它回到页面并打开这一件
    return <span className="flex min-w-0 items-center gap-1 text-sm">
      <Button variant="ghost" className="shrink-0" onClick={() => { actions.openView(); runtime.select(ticket.id) }}>
        <IconArrowLeft aria-hidden />{t('page.title')}
      </Button>
      <span className="shrink-0 text-muted-foreground" aria-hidden>/</span>
    </span>
  }
}
