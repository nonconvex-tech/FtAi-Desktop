import { memo, useMemo, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { IconAlertTriangle, IconCpu, IconX } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useDeviceName, useSessionDevice } from '@/composables/react/useRemoteDevice'
import { useSessionValue } from '@/composables/react/useSession'
import { useOptionalShell } from '@/composables/react/useShell'
import { useNoModels } from '@/composables/react/useSubmitStatus'
import { isDeviceNotConnected } from '@/lib/chat-error'
import { composerSessionOf } from '@/lib/composer-session'
import { logger } from '@/lib/logger'
import { useSubscriptionProviders } from '@/lib/subscription-providers'
import { cn } from '@/lib/utils'
import { DeviceProblem } from '../remote/DeviceStatus'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { ErrorCard } from './Blocks'
import { useChatFeatures } from './context'
import { GoalStatus } from './GoalStatus'
import { QueuedMessages } from './QueuedMessages'
import { OrchestratorStatus, TodoStatus } from './RunStatus'
import { STATUS_DIVIDED, STATUS_ICON, STATUS_ROW } from './StatusItem'
import { ActiveSubAgents } from './SubAgent'
import { SlotErrorBoundary } from '../SlotErrorBoundary'

/**
 * 输入框上方的状态区：发送错误在前，其后是唯一一张状态卡。卡里每一段自己取数据，没有要说的就什么都不画，
 * 一段都没有时整张卡不显示。各段展开与否属于某一个会话，换会话要重挂。
 */
export const SendStatus = memo(function SendStatus({ sessionId, onViewMcp }: { sessionId: string; onViewMcp?(): void }) {
  return (
    <>
      <SendError sessionId={sessionId} />
      <div className="relative z-0 -mb-4 mx-4 flex max-h-60 flex-col overflow-y-auto overscroll-contain rounded-2xl border border-border bg-card/95 pb-4 not-first:mt-2 empty:hidden">
        <DeviceNotice sessionId={sessionId} />
        <NoModelsNotice sessionId={sessionId} />
        <McpFailureNotice sessionId={sessionId} onView={onViewMcp} />
        <PluginStatus sessionId={sessionId} />
        <OrchestratorStatus sessionId={sessionId} />
        <QueuedMessages sessionId={sessionId} />
        <ActiveSubAgents sessionId={sessionId} />
        <TodoStatus sessionId={sessionId} />
        <GoalStatus sessionId={sessionId} />
      </div>
    </>
  )
})

function SendError({ sessionId }: { sessionId: string }) {
  const { sending, chat } = useApplication(), device = useSessionDevice(sessionId)
  const failed = useStore(sending.store, (state) => state.sessions.get(sessionId)?.error),
    interrupted = useStore(chat.store, (state) => state.sessions.get(sessionId)?.runError)
  const error = useMemo(() => sending.errorInfo(sessionId), [sending, sessionId, failed, interrupted])
  // 「设备没连上、内容已放回输入框」在设备连上后就过时了，不再显示（下一次发送会清掉它）
  if (!error || (isDeviceNotConnected(error) && device?.status.kind === 'ready')) return null
  return <ErrorCard error={error} sessionId={sessionId} />
}

/** 远程会话的设备没连上时：说明连接到了哪一步、为什么没连上，给出重试、移除或登录。 */
function DeviceNotice({ sessionId }: { sessionId: string }) {
  const app = useApplication(), shell = useOptionalShell(), device = useSessionDevice(sessionId), name = useDeviceName(device)
  if (!device || device.status.kind === 'ready') return null
  return (
    <div className={cn(STATUS_ROW, 'text-xs text-muted-foreground')} role="status" data-remote-device-status>
      <DeviceProblem app={app} shell={shell ?? undefined} device={device} name={name} compact />
    </div>
  )
}

/** 一句提示加几个去处理的按钮。 */
function Notice({ icon, text, children, ...props }: { icon: ReactNode; text: string; children: ReactNode; 'data-no-models-status'?: string; 'data-mcp-startup-warning'?: string }) {
  return (
    <div className={cn(STATUS_ROW, 'text-xs')} role="status" {...props}>
      {icon}
      <p className="min-w-0 flex-1 truncate text-muted-foreground">{text}</p>
      {children}
    </div>
  )
}

/** 本机一个模型都没有时：一步打开「设置 → 模型」配置自定义服务，未登录时同时提供登录入口。 */
function NoModelsNotice({ sessionId }: { sessionId: string }) {
  const { identity, personalSettings, workspace } = useApplication(), shell = useOptionalShell(), { t } = useCoreMessages()
  const noModels = useNoModels(sessionId), signedIn = useStore(identity, (state) => !!state.account?.user),
    scheduled = useStore(workspace.store, (state) => state.scheduledSessionIds.has(sessionId)),
    appSession = useSessionValue(sessionId, (session) => !!session.app),
    subscription = useSubscriptionProviders().length > 0 && !scheduled && !appSession
  if (!noModels) return null
  return (
    <Notice
      data-no-models-status=""
      icon={<IconCpu className={STATUS_ICON} aria-hidden="true" />}
      text={t(subscription ? 'chat.composer.noModelsGuideSubscription' : signedIn ? 'chat.composer.noModelsGuideSignedIn' : 'chat.composer.noModelsGuideSignedOut')}
    >
      <div className="flex shrink-0 items-center gap-1">
        {!signedIn && personalSettings && <Button variant="ghost" size="xs" onClick={() => { void personalSettings.startLogin() }}>{t('chat.composer.signInAction')}</Button>}
        {shell && <Button variant="ghost" size="xs" onClick={() => shell.openSettings('models')}>{t('chat.composer.configureModel')}</Button>}
      </div>
    </Notice>
  )
}

/**
 * 启动失败的 MCP 服务合成一行，最多列前 3 个；「查看」打开 /mcp 面板，忽略按钮忽略眼下所有服务的提示。
 * 还没发出第一条消息的新对话不提示。
 */
function McpFailureNotice({ sessionId, onView }: { sessionId: string; onView?(): void }) {
  const { composer, foundation: { messages } } = useApplication(), { t } = useCoreMessages()
  const names = useStore(composer.store, useShallow((state) => composer.startupFailures(state).map((server) => server.name))),
    started = useSessionValue(sessionId, (session) => session.pending !== true)
  if (!started || !names.length) return null
  // 用当前语言的列表连接词，不手工拼「、」或「, 」。
  const listed = new Intl.ListFormat(messages.locale(), { type: 'conjunction' }).format(names.slice(0, 3)),
    ignore = t('chat.mcpStartupFailure.ignore')
  return (
    <Notice
      data-mcp-startup-warning=""
      icon={<IconAlertTriangle className={cn(STATUS_ICON, 'text-warning')} aria-hidden="true" />}
      text={names.length === 1 ? t('chat.mcpStartupFailure.message', { name: names[0] })
        : names.length > 3 ? t('chat.mcpStartupFailure.summaryMore', { names: listed, count: messages.n(names.length) })
          : t('chat.mcpStartupFailure.summary', { names: listed })}
    >
      <Button variant="ghost" size="xs" onClick={onView}>{t('chat.mcpStartupFailure.view')}</Button>
      <Tooltip>
        <TooltipTrigger asChild><Button variant="ghost" size="icon-xs" aria-label={ignore} onClick={() => { void composer.ignoreStartupFailures() }}><IconX aria-hidden="true" /></Button></TooltipTrigger>
        <TooltipContent side="top">{ignore}</TooltipContent>
      </Tooltip>
    </Notice>
  )
}

/**
 * 插件挂在状态区的行，只画此刻要显示的；会话有变化时重新问一遍。
 * 插件可能来自第三方：`visible` 抛错时这一行不显示，只记 error，不拖垮整个状态区。
 */
function PluginStatus({ sessionId }: { sessionId: string }) {
  const { registry } = useChatFeatures(), session = useSessionValue(sessionId, (session) => session)
  const revision = useStore(registry.store, (state) => state.registrations.some(({ feature }) => !!feature.composer?.status) ? state.revision : -1)
  const rows = useMemo(() => {
    if (!session || revision < 0) return []
    const target = composerSessionOf(session)
    return registry.store.getState().registrations.flatMap(({ feature, serial }) => {
      const status = feature.composer?.status
      try {
        return status?.visible(target) ? [{ serial, feature, Row: status.component, target }] : []
      } catch (error) {
        logger.error('[features] composer status visible() failed; row hidden', { id: feature.id, error })
        return []
      }
    })
  }, [registry.store, session, revision])
  return rows.map(({ serial, feature, Row, target }) => <SlotErrorBoundary key={serial} feature={feature} slot="composerStatus"><div className={STATUS_DIVIDED}><Row session={target} /></div></SlotErrorBoundary>)
}
