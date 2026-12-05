import { isUnread } from '@/lib/sidebar-sessions'
import { useEffect, useRef, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { IconPlus, IconX, IconLayoutSidebarRightCollapse, IconMessageCirclePlus } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { MessageList } from './MessageList'
import { FeatureChatOverlay } from './FeatureComposer'
import { Composer } from './Composer'
import { Button, IconButton } from '@ftai/design-system'
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/Tooltip'
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter } from '../ui/Dialog'

export function SideChatButton({ sourceId }: { sourceId: string }) {
  const app = useApplication(), { t } = useCoreMessages()
  useStore(app.store, state => state.phase)
  const session = useStore(app.workspace.store, state => state.sessions.get(sourceId))
  return <Tooltip><TooltipTrigger asChild><IconButton variant="ghost" size="sm" label={t('shortcuts.actions.openSideChat')} disabled={!session || !app.sideChats.parentAvailable(sourceId)} onClick={() => { void app.sideChats.open(sourceId) }} icon={<IconMessageCirclePlus />} /></TooltipTrigger><TooltipContent>{t('shortcuts.actions.openSideChat')}</TooltipContent></Tooltip>
}

/** 显式会话作用域：标签隐藏只卸载视图，订阅/运行由应用持有，关闭交给 sideChats 收尾。 */
export function SideChatPanel({ active = true, keyboardSessionId }: { active?: boolean; keyboardSessionId?: string | null }) {
  const app = useApplication(), { t } = useCoreMessages()
  const closeId = useStore(app.sideChats.store, state => state.closePrompt), setCloseId = app.sideChats.requestClose
  const sourceId = useStore(app.workspace.store, state => state.currentSessionId)
  const notice = useStore(app.foundation.notices.store, state => !!state.notice)
  const { tabs: allTabs, scopes } = useStore(app.sideChats.store)
  const tabs = [...allTabs.values()].filter(tab => tab.sourceId === sourceId), scope = sourceId ? scopes.get(sourceId) : undefined
  const selected = tabs.find(tab => tab.id === scope?.activeId)
  const session = useStore(app.workspace.store, state => selected?.sessionId ? state.sessions.get(selected.sessionId) : undefined)
  // 标签名取各侧聊的首条用户消息；只订阅这几行标题与当前侧聊有没有消息，流式输出不重渲染整个面板。
  const titles = useStore(app.workspace.messages.store, useShallow(state => tabs.map(tab => state.messages.get(tab.sessionId ?? '')?.find(message => message.role === 'user')?.content.split('\n')[0] ?? '')))
  const empty = useStore(app.workspace.messages.store, state => !state.messages.get(selected?.sessionId ?? '')?.length)
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => { if (closeId && (!scope?.open || allTabs.get(closeId)?.sourceId !== sourceId)) setCloseId(null) }, [closeId, scope?.open, allTabs, sourceId])
  useEffect(() => { if (active && scope?.open && selected?.status === 'ready') body.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus({ preventScroll: true }) }, [active, scope?.open, selected?.id, selected?.status, session?.id])
  useEffect(() => { if (active && scope?.open && session && isUnread(session.readState)) app.workspace.markRead(session.id) }, [app, active, scope?.open, session?.id, session?.readState])
  if (!sourceId || !scope?.open || !selected) return null
  return <aside data-side-chat-panel data-chat-pane data-chat-session={session?.id} className="react-mcp-panel flex min-h-0 min-w-0 flex-col overflow-clip" aria-label={t('sidePanel.tabs.sideChat')}>
    <div className="page-toolbar page-toolbar-panel shrink-0"><div className="flex min-w-0 flex-1 overflow-x-auto" role="tablist" aria-label={t('sidePanel.tabs.sideChat')}>
      {tabs.map((tab, index) => <Button key={tab.id} id={'side-tab-'+tab.id} role="tab" aria-selected={tab.id === selected.id} aria-controls={'side-panel-'+tab.id} tabIndex={tab.id === selected.id ? 0 : -1} variant="ghost" size="md" className="tab-strip-tab shrink-0" onClick={() => app.sideChats.show(tab.id)} onKeyDown={event => {
        const next = event.key === 'ArrowRight' ? (index+1)%tabs.length : event.key === 'ArrowLeft' ? (index+tabs.length-1)%tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length-1 : -1
        if (next >= 0) { event.preventDefault(); app.sideChats.show(tabs[next].id); document.getElementById('side-tab-'+tabs[next].id)?.focus() }
      }}> <span className="max-w-48 truncate">{titles[index] || t('sidePanel.tabs.sideChat')}</span></Button>)}
    </div>
      <Action label={t('shortcuts.actions.openSideChat')} onClick={() => { void app.sideChats.open(sourceId) }}><IconPlus /></Action>
      <Action label={t('sidePanel.tabs.close')} onClick={() => setCloseId(selected.id)}><IconX /></Action>
      <Action label={t('chat.mcpApp.exitSidePanel')} onClick={() => app.sideChats.hide(sourceId)}><IconLayoutSidebarRightCollapse /></Action>
    </div>
    <div ref={body} id={'side-panel-'+selected.id} role="tabpanel" aria-labelledby={'side-tab-'+selected.id} className="relative flex min-h-0 flex-1 flex-col overflow-clip" data-side-chat-session={selected.sessionId}>
      {selected.status === 'creating' ? <p role="status" className="p-6 text-sm text-muted-foreground">{t('sidePanel.sideChat.preparing')}</p>
        : selected.status === 'error' ? <div role="alert" className="p-6 text-sm"><p>{t('sidePanel.sideChat.failedTitle')}</p><p className="text-xs text-muted-foreground">{t('sidePanel.sideChat.failedDescription')}</p><Button variant="outline" size="md" onClick={() => { void app.sideChats.retry(selected.id) }}>{t('sidePanel.sideChat.retry')}</Button></div>
          : session ? <><FeatureChatOverlay sessionId={session.id} blocked={!active || notice} />{empty && <p className="px-4 pt-4 text-xs text-muted-foreground">{t('sidePanel.sideChat.readyDescription')}</p>}<MessageList key={'messages:'+session.id} sessionId={session.id} /><Composer key={'composer:'+session.id} session={session} globalKeyboardNavigation={active && keyboardSessionId === session.id} /></> : null}
    </div>
    <Dialog open={!!closeId} onOpenChange={open => { if (!open) setCloseId(null) }}><DialogContent><DialogTitle>{t('sidePanel.sideChat.closeTitle')}</DialogTitle><DialogDescription>{t('sidePanel.sideChat.closeDescription')}</DialogDescription><DialogFooter><Button size="xl" variant="outline" onClick={() => setCloseId(null)}>{t('common.cancel')}</Button><Button size="xl" variant="destructive" onClick={() => { if (closeId) void app.sideChats.close(closeId); setCloseId(null) }}>{t('sidePanel.sideChat.closeConfirm')}</Button></DialogFooter></DialogContent></Dialog>
  </aside>
}
function Action({ label, onClick, children }: { label: string; onClick(): void; children: ReactNode }) {
  return <Tooltip><TooltipTrigger asChild><IconButton variant="ghost" size="sm" label={label} onClick={onClick} icon={children} /></TooltipTrigger><TooltipContent>{label}</TooltipContent></Tooltip>
}
