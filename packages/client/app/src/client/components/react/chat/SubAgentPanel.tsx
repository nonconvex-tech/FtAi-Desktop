import { useLayoutEffect, useMemo, useRef } from 'react'
import { useStore } from 'zustand'
import { IconX } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { presentMessages } from '@/composables/react/chat-presentation'
import type { PresentedChatMessage } from '@/lib/chat-turn-presentation'
import { Message } from './Message'
import { Button } from '../ui/Button'
import { EmptyState } from '../ui/EmptyState'
import { Spinner } from '../ui/Spinner'
import { TaskDetail } from './SessionWork'
import { taskStatus } from './WorkActions'
import { useSessionWork } from '@/composables/react/useSessionWork'

/** 最小只读面板；逐步更新沿用消息渲染，向上阅读后不被新步骤强制拉回。 */
export function SubAgentPanel() {
  const app = useApplication(), { t } = useCoreMessages()
  const panel = useStore(app.subAgents.store, state => state.panel)
  const status = useStore(app.subAgents.store, state => panel ? state.statuses.get(panel.sessionId) ?? 'running' : 'running')
  const work = useSessionWork(panel?.sideChatId ?? panel?.parentId ?? '')
  const task = work?.snapshot?.tasks.find(item => item.id === panel?.sessionId)
  const shown = work?.connection === 'offline' || work?.connection === 'loading' || panel?.historical ? 'unknown' : task ? taskStatus(task) : status
  const host = useRef<HTMLDivElement>(null), stick = useRef(true)
  // 沿用上一份展示投影：刷新时没变的消息保持引用，memo 的 Message 不重渲染。
  const cache = useRef<PresentedChatMessage[]>([])
  const entries = useMemo(() => cache.current = presentMessages(panel?.messages ?? [], cache.current), [panel?.messages])
  useLayoutEffect(() => { stick.current = true }, [panel?.sessionId])
  useLayoutEffect(() => { if (host.current && stick.current) host.current.scrollTop = host.current.scrollHeight }, [panel?.messages])
  if (!panel) return null
  return <aside className="react-mcp-panel flex min-h-0 min-w-0 flex-col" aria-label={panel.label} data-sub-agent-panel={panel.sessionId}>
    <header className="page-toolbar page-toolbar-panel shrink-0"><span className="min-w-0 flex-1 truncate text-sm font-medium">{panel.label}</span><span role="status" className="text-xs text-muted-foreground">{t('chat.subAgent.status.'+shown)}</span><Button size="icon-xs" variant="ghost" aria-label={t('common.close')} onClick={app.subAgents.close}><IconX /></Button></header>
    {panel.historical && <p className="p-3 text-sm text-muted-foreground">{t('chat.subAgent.work.historical')}</p>}
    {work && !panel.sideChatId && !panel.historical && <TaskDetail work={work} sessionId={panel.parentId} task={task} />}
    {panel.loading && !panel.loaded && <p role="status" className="flex justify-center p-6"><Spinner size="md" label={t('common.loading')} /></p>}
    {panel.failed && <div role="alert" className="p-4 text-sm"><p>{t(panel.loaded ? 'sidePanel.subAgent.refreshFailed' : 'sidePanel.subAgent.loadFailed')}</p><Button size="sm" variant="outline" onClick={() => app.subAgents.retry()}>{t('common.retry')}</Button></div>}
    <div ref={host} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain" onScroll={() => { const node = host.current; if (node) stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48 }}>
      <div className="min-w-0 space-y-3 p-4">{entries.map(entry => <Message key={entry.message.id} entry={entry} cwd={panel.cwd} embedded />)}</div>
      {!panel.historical && !panel.loading && !panel.failed && !entries.length && <EmptyState title={t('sidePanel.subAgent.emptyTitle')} description={t('sidePanel.subAgent.emptyDescription')} />}
    </div>
  </aside>
}
