import { useLayoutEffect, useMemo, useRef } from 'react'
import { IconAlertTriangle, IconPlayerPlay, IconPlayerStopFilled, IconRefresh } from '@tabler/icons-react'
import { useStore } from 'zustand'
import { presentMessages } from '@/composables/react/chat-presentation'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import type { PanelTab } from '@/stores/react/panel-state'
import { Message } from '../chat/Message'
import { Button } from '../ui/Button'
import { EmptyState } from '../ui/EmptyState'
import { LoadingRow } from '../ui/LoadingRow'
import { Notice } from '../ui/Notice'
import { Spinner } from '../ui/Spinner'
import { StatusDot } from '../ui/StatusDot'
import { Toolbar, ToolbarActions, ToolbarContent } from '../ui/Toolbar'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

/** 子 Agent 的过程：只读消息，运行中可停止，停下或失败后可继续。 */
export function SubAgentPanel({
  tab,
  visible
}: {
  tab: Extract<PanelTab, { kind: 'subAgent' }>
  visible: boolean
}) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    host = useRef<HTMLDivElement>(null),
    stick = useRef(true)
  const panel = useStore(app.subAgents.store, (s) => s.panels.get(tab.sessionId)),
    status = useStore(app.subAgents.store, (s) => s.statuses.get(tab.sessionId) ?? 'running'),
    busy = useStore(app.subAgents.store, (s) => s.busyKeys.has(`agent:${tab.sessionId}`)),
    parentArchived = useStore(app.workspace.store, (s) => !!s.sessions.get(tab.parentId)?.archived)
  const statusLabel = (value: string) => t('sidePanel.subAgent.status.' + value)
  const dotTone = status === 'running' ? 'success' : status === 'failed' ? 'danger' : 'neutral'
  const canStop = !parentArchived && status === 'running'
  const canResume = !parentArchived && (status === 'failed' || status === 'stopped')
  const entries = useMemo(() => presentMessages(panel?.messages ?? []), [panel?.messages])
  // 首次打开时内容还没开始读取，与读取中同样显示加载态
  const loading = !panel || panel.loading,
    loaded = !!panel?.loaded,
    label = tab.label || t('sidePanel.tabs.subAgent')
  useLayoutEffect(() => {
    if (visible) app.subAgents.open(tab)
  }, [app, tab.sessionId, tab.parentId, tab.cwd, visible])
  useLayoutEffect(() => {
    if (visible && host.current && stick.current) host.current.scrollTop = host.current.scrollHeight
  }, [visible, panel?.messages])
  const handleStop = () => {
    void app.subAgents.stop(tab.parentId, tab.sessionId).catch(() => {
      app.foundation.notices.showNotice('error', t('chat.subAgent.actions.stopFailed'))
    })
  }
  const handleResume = () => {
    void app.subAgents.resume(tab.parentId, [tab.sessionId]).then(outcomes => {
      const failed = outcomes.find(item => item.status === 'failed')
      if (failed) app.foundation.notices.showNotice('error', failed.error || t('chat.subAgent.actions.resumeError'))
    }).catch(() => {
      app.foundation.notices.showNotice('error', t('chat.subAgent.actions.resumeError'))
    })
  }
  return (
    <section data-sub-agent-panel={tab.sessionId} className="flex min-h-0 flex-1 flex-col">
      <Toolbar as="header" size="panel">
        <ToolbarContent>
          <StatusDot tone={dotTone} />
          <span className="truncate text-xs text-muted-foreground" title={label}>
            {label}
          </span>
          <span role="status" className={status === 'failed' ? 'shrink-0 text-xs text-destructive' : 'shrink-0 text-xs text-muted-foreground'}>
            · {statusLabel(status)}
          </span>
        </ToolbarContent>
        <ToolbarActions>
          {canStop && (
            <Button
              variant="ghost"
              size="xs"
              className="shrink-0 gap-1"
              data-subagent-panel-stop
              disabled={busy}
              onClick={handleStop}
            >
              {busy ? <Spinner /> : <IconPlayerStopFilled className="size-3" />}
              <span>{t('chat.subAgent.actions.stop')}</span>
            </Button>
          )}
          {canResume && (
            <Button
              variant="ghost"
              size="xs"
              className="shrink-0 gap-1"
              data-subagent-panel-resume
              disabled={busy}
              onClick={handleResume}
            >
              {busy ? <Spinner /> : <IconPlayerPlay className="size-3" />}
              <span>{t('chat.subAgent.actions.resume')}</span>
            </Button>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t('sidePanel.subAgent.refresh')}
                disabled={loading}
                onClick={() => app.subAgents.retry()}
              >
                <IconRefresh className={loading ? 'animate-spin' : ''} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('sidePanel.subAgent.refresh')}</TooltipContent>
          </Tooltip>
        </ToolbarActions>
      </Toolbar>
      {loading && !loaded ? (
        <LoadingRow fill label={t('sidePanel.subAgent.loading')} />
      ) : panel?.failed && !loaded ? (
        <EmptyState
          fill
          tone="destructive"
          icon={<IconAlertTriangle />}
          title={t('sidePanel.subAgent.loadFailed')}
          action={
            <Button size="sm" variant="outline" onClick={() => app.subAgents.retry()}>
              {t('common.retry')}
            </Button>
          }
        />
      ) : (
        <div
          ref={host}
          className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
          onScroll={() => {
            const n = host.current
            if (n) stick.current = n.scrollHeight - n.scrollTop - n.clientHeight < 48
          }}
        >
          {panel?.failed && (
            <Notice
              tone="danger"
              className="m-2"
              title={t('sidePanel.subAgent.refreshFailed')}
              action={
                <Button size="xs" variant="ghost" onClick={() => app.subAgents.retry()}>
                  {t('common.retry')}
                </Button>
              }
            />
          )}
          {entries.length ? (
            // 消息间距交给消息组件自身（与主聊天一致）
            <div className="min-w-0 px-4 pb-4">
              {entries.map((entry) => (
                <Message key={entry.message.id} entry={entry} cwd={tab.cwd} embedded />
              ))}
            </div>
          ) : (
            <EmptyState
              fill
              title={t('sidePanel.subAgent.emptyTitle')}
              description={t('sidePanel.subAgent.emptyDescription')}
            />
          )}
        </div>
      )}
    </section>
  )
}
