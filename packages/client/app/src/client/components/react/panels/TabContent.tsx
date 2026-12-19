import { isUnread } from '@/lib/sidebar-sessions'
import { createElement, memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { IconAlertTriangle, IconMessageCirclePlus, IconPlayerPlay, IconPlayerStopFilled, IconRefresh } from '@tabler/icons-react'
import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { useShell } from '@/composables/react/useShell'
import { logger } from '@/lib/logger'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { featureTabValue, type PanelTab } from '@/stores/react/panels'
import { BrowserContent } from './BrowserContent'
import { presentMessages } from '@/composables/react/chat-presentation'
import { Message } from '../chat/Message'
import { MessageList } from '../chat/MessageList'
import { FeatureChatOverlay } from '../chat/FeatureComposer'
import { Composer } from '../chat/Composer'
import { FilePanel } from './Files'
import { ReviewPanel } from './ReviewPanel'
import { Button } from '../ui/Button'
import { Notice } from '../ui/Notice'
import { Spinner } from '../ui/Spinner'
import { StatusDot } from '../ui/StatusDot'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

/** 固定树位置的内容宿主：面板开合与切换完整视图只改外壳几何，不换 portal 容器或 key；memo 隔离避免外壳尺寸变动重渲染内部重内容。 */
export const TabContent = memo(function TabContent({ tab, visible }: { tab: PanelTab; visible: boolean }) {
  const { panels } = useShell()
  // 只有当前可见的功能标签需要响应 focusRevision，避免隐藏标签或核心标签被无关聚焦事件唤醒。
  const focusRevision = useStore(panels.store, (state) =>
    visible && 'registration' in tab ? state.focusRevision : 0
  )
  useLayoutEffect(() => {
    if (visible && 'registration' in tab) {
      try {
        tab.registration.feature.sidePanelTab?.focus?.(featureTabValue(tab))
      } catch (error) {
        logger.warn('[react:panels] feature focus failed', { kind: tab.kind, error })
      }
    }
  }, [tab.id, visible, focusRevision])
  if (tab.kind === 'file') return <FilePanel tab={tab} visible={visible} />
  if (tab.kind === 'review') return <ReviewPanel tab={tab} visible={visible} />
  if (tab.kind === 'browser') return <BrowserContent id={tab.id} visible={visible} />
  if (tab.kind === 'mcpApp') return <McpContent appKey={tab.key} visible={visible} />
  if (tab.kind === 'sideChat') return <SideChatContent id={tab.id} visible={visible} />
  if (tab.kind === 'subAgent') return <SubAgentContent tab={tab} visible={visible} />
  if ('registration' in tab)
    return createElement(tab.registration.feature.sidePanelTab!.component, { tab: featureTabValue(tab) })
  return null
})
function McpContent({ appKey, visible }: { appKey: string; visible: boolean }) {
  const { mcpApps } = useApplication(),
    host = useRef<HTMLDivElement>(null)
  const entry = useStore(mcpApps.store, (state) => state.entries.get(appKey))
  useLayoutEffect(() => {
    if (visible && host.current && entry) return mcpApps.registerHost(appKey, 'fullscreen', host.current)
  }, [mcpApps, appKey, entry?.instanceId, visible])
  return <div ref={host} data-mcp-app-panel-host={entry?.item.id} className="relative min-h-0 flex-1" />
}
function SideChatContent({ id, visible }: { id: string; visible: boolean }) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    body = useRef<HTMLDivElement>(null),
    composer = useRef<HTMLDivElement>(null),
    [composerHeight, setComposerHeight] = useState(112)
  const tab = useStore(app.sideChats.store, (s) => s.tabs.get(id)),
    session = useStore(app.workspace.store, (s) => s.sessions.get(tab?.sessionId ?? '')),
    empty = useStore(app.workspace.messages.store, (s) => !s.messages.get(tab?.sessionId ?? '')?.length)
  const focused = useStore(app.chatNavigation.store, (s) => s.focusedSessionId)
  const notice = useStore(app.foundation.notices.store, state => !!state.notice)
  useLayoutEffect(() => {
    if (visible && tab?.status === 'ready')
      body.current
        ?.querySelector<HTMLElement>('[contenteditable="true"]')
        ?.focus({ preventScroll: true })
  }, [visible, tab?.status, session?.id])
  useLayoutEffect(() => {
    // 侧聊标签看得见时，它结束的一轮就算读过
    if (visible && session && isUnread(session.readState)) app.workspace.markRead(session.id)
  }, [app, visible, session?.id, session?.readState])
  useLayoutEffect(() => {
    // 输入框悬浮在底部，消息末尾与空态按实测高度避让；标签隐藏时零高度不覆盖最后一次有效测量。
    // 侧聊在创建中就会先拿到 sessionId，输入框要等 status 变为 ready 才挂载；只依赖 sessionId 会错过节点，composerHeight 停在初始值，滚动到底时消息会压到待办状态卡下面。
    const node = composer.current
    if (!node) return
    const measure = () => { if (node.offsetHeight > 0) setComposerHeight(node.offsetHeight) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [session?.id, tab?.status])
  // 与主聊天同一静止偏移：输入框离底 4px，消息区多留同样的距离。
  const inset = composerHeight + 4
  return (
    <section
      ref={body}
      data-side-chat-panel
      data-chat-pane
      data-chat-session={session?.id}
      data-side-chat-session={session?.id}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip"
      // 侧聊列宽两侧各留 0.5rem，消息与输入框共用
      style={{ '--chat-column-width': 'calc(100% - 1rem)' } as CSSProperties}
    >
      {tab?.status === 'creating' ? (
        <div
          role="status"
          aria-live="polite"
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
        >
          <Spinner size="md" className="text-muted-foreground" />
          <p className="text-sm font-medium">{t('sidePanel.sideChat.preparing')}</p>
        </div>
      ) : tab?.status === 'error' ? (
        <div role="alert" className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
          <span className="flex size-10 items-center justify-center rounded-2xl bg-destructive/10 text-destructive">
            <IconAlertTriangle className="size-5" />
          </span>
          <p className="mt-4 text-sm font-medium">{t('sidePanel.sideChat.failedTitle')}</p>
          <p className="mt-1 max-w-72 text-xs leading-5 text-muted-foreground">
            {t('sidePanel.sideChat.failedDescription')}
          </p>
          {!!errorText(tab.error) && (
            <p className="mt-2 max-w-72 break-words text-xs leading-4 text-destructive">
              {errorText(tab.error)}
            </p>
          )}
          <Button
            size="md"
            variant="outline"
            className="mt-4"
            onClick={() => {
              void app.sideChats.retry(id)
            }}
          >
            {t('sidePanel.sideChat.retry')}
          </Button>
        </div>
      ) : session ? (
        <>
          <FeatureChatOverlay sessionId={session.id} blocked={!visible || notice} />
          <div
            className="relative flex min-h-0 flex-1 flex-col"
            style={{ '--chat-composer-height': `${composerHeight}px` } as CSSProperties}
          >
            <div className="flex min-h-0 flex-1 flex-col pb-2">
              <MessageList sessionId={session.id} bottomInset={inset} />
            </div>
            {/* 空侧聊的引导覆盖在消息区中央，不挡输入框 */}
            {empty && (
              <div
                className="pointer-events-none absolute inset-x-0 top-0 z-10 flex flex-col items-center justify-center px-6 text-center"
                style={{ bottom: inset }}
              >
                <IconMessageCirclePlus className="size-7 text-muted-foreground" stroke={1.75} aria-hidden="true" />
                <p className="mt-4 text-base font-medium leading-6 text-foreground">
                  {t('sidePanel.sideChat.readyTitle')}
                </p>
                <p className="mt-2 max-w-sm text-sm leading-5 text-muted-foreground">
                  {t('sidePanel.sideChat.readyDescription')}
                </p>
              </div>
            )}
            <div ref={composer} className="absolute inset-x-0 bottom-1 z-20">
              <Composer
                session={session}
                globalKeyboardNavigation={visible && focused === session.id}
              />
            </div>
          </div>
        </>
      ) : null}
    </section>
  )
}
/** 侧聊创建失败的原因：取 Error 的 message，其余按字符串显示。 */
function errorText(error: unknown) {
  if (error === undefined || error === null) return ''
  return error instanceof Error ? error.message : String(error)
}
function SubAgentContent({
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
      <header className="flex h-9 shrink-0 items-center gap-2 border-b border-border/70 px-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <StatusDot tone={dotTone} />
          <span className="truncate text-xs text-muted-foreground" title={label}>
            {label}
          </span>
          <span role="status" className={status === 'failed' ? 'shrink-0 text-xs text-destructive' : 'shrink-0 text-xs text-muted-foreground'}>
            · {statusLabel(status)}
          </span>
        </div>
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
      </header>
      {loading && !loaded ? (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Spinner />
          <span>{t('sidePanel.subAgent.loading')}</span>
        </div>
      ) : panel?.failed && !loaded ? (
        <div role="alert" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <p className="text-sm font-medium text-foreground">{t('sidePanel.subAgent.loadFailed')}</p>
          <Button size="lg" variant="outline" onClick={() => app.subAgents.retry()}>
            {t('common.retry')}
          </Button>
        </div>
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
            <div className="flex min-h-48 flex-col items-center justify-center gap-1 px-6 text-center">
              <p className="text-sm font-medium text-foreground">{t('sidePanel.subAgent.emptyTitle')}</p>
              <p className="text-xs text-muted-foreground">{t('sidePanel.subAgent.emptyDescription')}</p>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
