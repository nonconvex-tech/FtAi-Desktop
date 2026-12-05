import { memo, useMemo, useRef } from 'react'
import { useStore } from 'zustand'
import { IconAlertTriangle, IconArrowUp, IconCpu, IconLoader2, IconPlayerStopFilled, IconX } from '@tabler/icons-react'
import type { Session } from '@/types'
import { composerPrimaryAction } from '@/lib/before-send'
import { composerVisibleGoal } from '@/lib/chat-goal'
import { isDeviceNotConnected } from '@/lib/chat-error'
import { composerSessionOf } from '@/lib/composer-session'
import { logger } from '@/lib/logger'
import { cn } from '@ftai/design-system'
import { orchestratorModelName, resolveModelSelection } from '@/lib/model-selection'
import { draftHasPayload, draftHasTextContent } from '@/stores/react/composer'
import { modelsOn } from '@/stores/react/workspace'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Button, IconButton } from '@ftai/design-system'
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/Tooltip'
import { OrchestratorStatus, GoalStatus, TodoStatus } from './RunStatus'
import { SubAgentStatusRow, useSessionSubAgents } from './SubAgent'
import { activeSubAgentBatch } from '@/lib/chat-summary-items'
import { ErrorCard } from './Blocks'
import { QueuedMessageList } from './QueuedMessages'
import { useChatFeatures } from './context'
import { useOptionalShell } from '@/composables/react/useShell'
import { useDeviceName, useRemoteDevice } from '@/composables/react/useRemoteDevice'
import { DeviceProblem } from '../remote/DeviceStatus'
import { STATUS_ROW } from './composer-status'
import { NO_DRAFT } from '@/stores/react/workspace'

const PRIMARY ='size-7 rounded-full bg-foreground text-background shadow-none hover:bg-foreground/90 active:bg-foreground/80'
// 还原卡里的深色小按钮。
const CARD_ACTION = 'h-6 shrink-0 rounded-md bg-foreground px-2.5 text-background shadow-none hover:bg-foreground/90 hover:text-background active:bg-foreground/80'

/** 发送按钮的提示与无障碍名称：工作树挡着发送时说明先做什么。 */
function sendLabelKey(session: Session | undefined, goal: boolean, restorePrompted: boolean, settingUpWorktree: boolean) {
  if (session?.worktree?.handoff?.failure) return 'worktree.handoff.recoveryRequiredToContinue'
  if (restorePrompted) return 'worktree.restoreRequiredToContinue'
  if (session?.worktreeCreationFailure) return 'worktree.retryRequiredToContinue'
  if (settingUpWorktree) return 'worktree.setupPendingSend'
  return goal ? 'chat.composer.sendAsGoal' : 'chat.composer.send'
}

/**
 * 视图只投影同一门禁；同步防重和异步所有权都在应用状态层。
 * 主按钮：等待发送前准备（插件钩子、首轮转正、设置落盘与目录核验）时可取消这次准备，
 * 运行中且输入框为空时停止这一轮，其余是发送，同一时刻只有一个。
 */
export const SendControls = memo(function SendControls({ sessionId }: { sessionId: string }) {
  const app = useApplication(), { t } = useCoreMessages()
  useStore(app.store, state => state.phase)
  useStore(app.browserTools.store, state => state.executorReady)
  useStore(app.chat.store, state => state.followingEnabled)
  const session = useStore(app.workspace.store, state => state.sessions.get(sessionId))
  // 仅订阅 goal 与非空布尔标志，避免每次打字因 SessionDraft 新引用触发重渲染（仅空↔非空或 goal 切换时渲染）。
  const goal = useStore(app.workspace.drafts.store, state => !!(state.drafts.get(sessionId) ?? NO_DRAFT).draftGoal)
  const hasDraftPayload = useStore(app.workspace.drafts.store, state => draftHasPayload(state.drafts.get(sessionId) ?? NO_DRAFT))
  useStore(app.workspace.drafts.store, state => {
    const draft = state.drafts.get(sessionId) ?? NO_DRAFT
    return draft.draftGoal ? draftHasTextContent(draft) : false
  })
  useStore(app.workspace.store, state => state.ready)
  const localModels = useStore(app.workspace.store, state => state.models)
  const localModelsLoaded = useStore(app.identity, state => state.models !== null)
  useStore(app.workspace.store, state => state.selection)
  useStore(app.workspace.store, state => state.deviceModels)
  useStore(app.workspace.store, state => state.queueModeEnabled)
  useStore(app.workspace.store, state => {
    const projectId = state.sessions.get(sessionId)?.projectId
    return !!projectId && state.blockedProjects.has(projectId)
  })
  // 会话操作（交接、自动清理等）结束时只释放这把锁，不订阅它按钮会停在禁用。
  useStore(app.workspace.store, state => state.operatingSessionIds.has(sessionId))
  const settingUpWorktree = useStore(app.workspace.store, state => state.settingUpWorktreeIds.has(sessionId))
  const device = useRemoteDevice(session), deviceName = useDeviceName(device)
  const sending = useStore(app.sending.store, state => state.sessions.get(sessionId))
  const restorePrompted = !!sending?.restorePrompted
  const gatePreparing = useStore(app.sending.gate.store, state => state.sessions.has(sessionId))
  const state = useStore(app.chat.store, state => state.sessions.get(sessionId))
  const running = !!(state?.running || state?.queue.running), disabled = !app.sending.canSubmit(sessionId)
  // 工作树创建/重试由专属禁用态说明；一旦进入流式运行则交给运行态（空草稿停止、有草稿排队）。
  const preparing = gatePreparing || (!!sending?.preparing && !running && !settingUpWorktree)
  const action = composerPrimaryAction({ preparing, streaming: running, hasPayload: hasDraftPayload && app.composer.hasPayload(sessionId) })
  if (action !== 'send') {
    const label = t(action === 'cancelPreparing' ? 'chat.composer.cancelPreparingSend' : 'chat.composer.stop')
    return <div className="flex items-center gap-1">
      {/* 实心停止方块只占 24 网格中的 16 格，图标放到 15px，方块才约 10px */}
      <Tooltip><TooltipTrigger asChild><IconButton variant="primary" size="lg" className={cn(PRIMARY, '[&_svg]:!size-[15px]')} disabled={state?.stopping} label={label} onClick={() => app.sending.stop(sessionId)} icon={<IconPlayerStopFilled />} /></TooltipTrigger><TooltipContent side="top">{label}</TooltipContent></Tooltip>
    </div>
  }
  const noLocalModels = !device && localModelsLoaded && !localModels.providers.some(group => group.models.length > 0)
  // 远程会话的设备没连上：发送按钮说明原因（发送门禁同样拦着，见 stores/react/sending.ts）
  const label = device && device.status.kind !== 'ready'
    ? t('sidebar.remoteDevices.notConnected', { device: deviceName })
    : t(sendLabelKey(session, goal, restorePrompted, settingUpWorktree))
  const tooltip = disabled && hasDraftPayload && noLocalModels
    ? t('chat.composer.configureModelToSend')
    : label
  return <div className="flex items-center gap-1">
    <Tooltip><TooltipTrigger asChild><span tabIndex={disabled ? 0 : undefined} className="inline-flex"><IconButton variant="primary" size="lg" className={cn(PRIMARY, 'disabled:opacity-30 disabled:hover:bg-foreground disabled:active:bg-foreground')} disabled={disabled} label={label} onClick={() => { void app.composer.requestSubmit(sessionId) }} icon={<IconArrowUp className="size-4" stroke={2.5} />} /></span></TooltipTrigger><TooltipContent side="top">{tooltip}</TooltipContent></Tooltip>
  </div>
})

/**
 * 远程会话的设备没连上时，状态卡的第一行：说明连接到了哪一步、为什么没连上，给出重试、移除或登录。
 * 已连接时不出现，所以平时状态卡不因它多一行。
 */
function RemoteDeviceRow({ session }: { session: Session }) {
  const app = useApplication(), shell = useOptionalShell()
  const device = useRemoteDevice(session), name = useDeviceName(device)
  if (!device || device.status.kind === 'ready') return null
  return <div className={cn(STATUS_ROW, 'text-xs text-muted-foreground')} role="status" data-remote-device-status>
    <DeviceProblem app={app} shell={shell ?? undefined} device={device} name={name} compact />
  </div>
}

/**
 * 插件挂在状态区的行，只留此刻要显示的。
 * 插件可能来自第三方：`visible` 抛错时这一行不显示，只记 error，不拖垮整个状态栏。
 */
function useComposerStatusRows(session: Session | undefined) {
  const host = useChatFeatures()
  const statusRevision = useStore(host.registry.store, state =>
    state.registrations.some(registration => !!registration.feature.composer?.status) ? state.revision : -1
  )
  return useMemo(() => {
    if (!session || statusRevision < 0) return []
    const target = composerSessionOf(session)
    return host.registry.store.getState().registrations.flatMap(({ feature, serial }) => {
      const status = feature.composer?.status
      if (!status) return []
      try {
        return status.visible(target) ? [{ serial, component: status.component, session: target }] : []
      } catch (error) {
        logger.error('[features] composer status visible() failed; row hidden', { id: feature.id, error })
        return []
      }
    })
  }, [host.registry.store, session, statusRevision])
}

/**
 * 输入框上方的状态区：发送错误在前，其后是唯一一张状态卡
 * （MCP 启动失败、插件状态行、宿主队列、待办与 Goal）。
 * 工作树还原卡与交接恢复卡不受联想浮层与交互卡片影响，由 Composer 排在输入区最前。
 */
export const SendStatus = memo(function SendStatus({ sessionId, hidden = false, onViewMcp }: { sessionId: string; hidden?: boolean; onViewMcp?(): void }) {
  const app = useApplication()
  const session = useStore(app.workspace.store, state => state.sessions.get(sessionId))
  // 发送错误（errorInfo）读自发送状态，订阅它才能随错误出现与清除重渲染。
  useStore(app.sending.store, state => state.sessions.get(sessionId))
  const state = useStore(app.chat.store, state => state.sessions.get(sessionId)), queue = state?.queue
  const sideChat = !!session?.ephemeralKind
  // 侧聊没有 Goal 的入口（分叉时宿主插件清掉了继承来的 Goal），不显示。
  const goal = useStore(app.goals.store, state => sideChat ? null : composerVisibleGoal(state.goals.get(sessionId)))
  const interaction = useStore(app.interactions.store, state => state.requests.some(item => item.sessionId === sessionId))
  const rawError = app.sending.errorInfo(sessionId)
  // startupFailures 只依赖 MCP 告警相关字段，避免订阅整份 composer.store 并在 skills/catalogs/packs 变更时重渲染。
  useStore(app.composer.store, state => state.mcpWarningsReady)
  useStore(app.composer.store, state => state.servers)
  useStore(app.composer.store, state => state.ignoredMcpFailures)
  const rows = useComposerStatusRows(session)
  const device = useRemoteDevice(session)
  const remoteVisible = !!device && device.status.kind !== 'ready'
  const localModelsLoaded = useStore(app.identity, state => state.models !== null)
  const localModels = useStore(app.workspace.store, state => state.models)
  // 本机会话没有任何可用模型（例如跳过登录尚未配置 API Key 或删光自定义模型）：在输入框顶部给出一步直达配置/登录的提示行。
  const noModelsVisible = !session?.device && localModelsLoaded && !localModels.providers.some(group => group.models.length > 0)
  // 「设备没连上、内容已放回输入框」在设备连上后就过时了，不再显示（下一次发送会清掉它）
  const error = rawError && !(isDeviceNotConnected(rawError) && device?.status.kind === 'ready') ? rawError : null
  // Orchestrator 会话运行中：这一轮的阶段与实际在跑的模型（模型按会话的选择从目录里取）。
  const orchestratorModel = useStore(app.workspace.store, workspace => {
    const phase = state?.running && state.operation !== 'compaction' ? state.orchestratorPhase : undefined
    if (!phase || !session) return undefined
    const { models, selection } = modelsOn(workspace, session.device)
    return orchestratorModelName(models.providers, resolveModelSelection(models.providers, { providerName: session.selectedProviderName, model: session.selectedModel }, selection), phase)
  })
  // 这次对话里还在跑的一批子 Agent：只认订阅回来的状态，打开旧对话时不会把已结束的先当成进行中闪一下
  const subAgents = useSessionSubAgents(sessionId)
  const batch = activeSubAgentBatch(subAgents.agents, id => subAgents.known(id) === 'running')
  const failures = app.composer.startupFailures()
  // 侧聊继承了主对话分叉那一刻的待办，宿主到侧聊自己的第一轮开始时才清空：还没有自己的轮次时先不显示，等宿主清空之后再跟随。
  const inherited = useRef<{ sessionId: string; active: boolean } | null>(null)
  if (inherited.current?.sessionId !== sessionId) inherited.current = { sessionId, active: sideChat && !app.workspace.messages.get(sessionId).length }
  if (inherited.current.active && !state?.todos.length) inherited.current.active = false
  const todos = inherited.current.active ? [] : state?.todos ?? []
  if (hidden || interaction) return null
  // 还没发出第一条消息的新对话不提示 MCP 启动失败：新对话页上方不出现状态栏。
  const mcpVisible = !!session && session.pending !== true && failures.length > 0
  const queued = queue?.items ?? []
  // 压缩期间宿主也不在运行，但排着的消息会在压缩结束后运行，不算停着。
  const parked = !queue?.running && !state?.running
  return <div className="shrink-0 space-y-2" data-send-status>
    {error && <ErrorCard error={error} sessionId={sessionId} />}
    {(remoteVisible || noModelsVisible || mcpVisible || !!rows.length || !!orchestratorModel || !!queued.length || !!batch.length || !!todos.length || !!goal) && <div className="relative z-0 -mb-4 mx-4 flex max-h-60 flex-col overflow-hidden rounded-2xl border border-border bg-card/95 pb-4">
      {remoteVisible && session && <RemoteDeviceRow session={session} />}
      {noModelsVisible && <NoModelsRow />}
      {mcpVisible && <McpStartupFailureRow names={failures.map(server => server.name)} onView={onViewMcp} />}
      {/* MCP 提示与它下面的第一行之间不画分隔线；插件行之间、插件行与之后的行之间画。 */}
      {rows.map(({ serial, component: Row, session: target }, index) => <div key={serial} className={cn(index > 0 && 'border-t border-border/60')}><Row session={target} /></div>)}
      {orchestratorModel && state?.orchestratorPhase && <div className={cn(!!rows.length && 'border-t border-border/60')}><OrchestratorStatus phase={state.orchestratorPhase} model={orchestratorModel} /></div>}
      {!!queued.length && <QueuedMessageList className={cn((rows.length || orchestratorModel) && 'border-t border-border/60')} sessionId={sessionId} items={queued} parked={parked} steerable={!!queue?.running} />}
      {!!batch.length && <div className={cn('flex min-h-0 flex-col', (rows.length || orchestratorModel || queued.length) && 'border-t border-border/60')}><SubAgentStatusRow key={sessionId} batch={batch} status={subAgents.status} idle={!state?.running && !queue?.running} cwd={session?.cwd ?? ''} /></div>}
      {!!todos.length && <div className={cn('flex min-h-0 flex-col', (rows.length || orchestratorModel || queued.length || batch.length) && 'border-t border-border/60')}><TodoStatus key={sessionId} todos={todos} /></div>}
      {goal && <div className={cn('shrink-0', (rows.length || orchestratorModel || queued.length || batch.length || todos.length) && 'border-t border-border/60')}><GoalStatus key={sessionId} sessionId={sessionId} /></div>}
    </div>}
  </div>
})

/** 本机暂无可用模型时的引导行：一步打开「设置 → 模型」配置自定义服务，未登录时同时提供登录入口。 */
function NoModelsRow() {
  const app = useApplication(), shell = useOptionalShell(), { t } = useCoreMessages()
  const signedIn = useStore(app.identity, state => Boolean(state.account?.user))
  return <div className={cn(STATUS_ROW, 'text-xs text-muted-foreground')} role="status" data-no-models-status>
    <IconCpu className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    <p className="min-w-0 flex-1 truncate">{t(signedIn ? 'chat.composer.noModelsGuideSignedIn' : 'chat.composer.noModelsGuideSignedOut')}</p>
    <div className="flex shrink-0 items-center gap-1">
      {!signedIn && app.personalSettings && (
        <Button variant="ghost" size="xs" className="shrink-0 text-xs" onClick={() => { void app.personalSettings!.startLogin() }}>
          {t('chat.composer.signInAction')}
        </Button>
      )}
      {shell && (
        <Button variant="ghost" size="xs" className="shrink-0 text-xs font-medium text-foreground" onClick={() => shell.openSettings('models')}>
          {t('chat.composer.configureModel')}
        </Button>
      )}
    </div>
  </div>
}

/** 所有失败的服务合成一行，最多列前 3 个；「查看」打开 /mcp 面板，忽略按钮忽略眼下所有服务的提示。 */
function McpStartupFailureRow({ names, onView }: { names: readonly string[]; onView?(): void }) {
  const app = useApplication(), { t } = useCoreMessages()
  // 用当前语言的列表连接词，不手工拼「、」或「, 」。
  const listed = new Intl.ListFormat(app.foundation.messages.locale(), { type: 'conjunction' }).format(names.slice(0, 3))
  const summary = names.length === 1
    ? t('chat.mcpStartupFailure.message', { name: names[0] })
    : names.length > 3
      ? t('chat.mcpStartupFailure.summaryMore', { names: listed, count: app.foundation.messages.n(names.length) })
      : t('chat.mcpStartupFailure.summary', { names: listed })
  return <div className="flex items-center gap-2 px-3 pb-1 text-xs leading-5 text-muted-foreground" role="status" data-mcp-startup-warning>
    <IconAlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
    <p className="min-w-0 flex-1 truncate">{summary}</p>
    <Button variant="ghost" size="xs" className="shrink-0 text-xs" onClick={onView}>{t('chat.mcpStartupFailure.view')}</Button>
    <Tooltip><TooltipTrigger asChild><IconButton variant="ghost" size="xs" className="shrink-0 text-muted-foreground" label={t('chat.mcpStartupFailure.ignore')} onClick={() => { void app.composer.ignoreStartupFailures() }} icon={<IconX className="size-3.5" aria-hidden="true" />} /></TooltipTrigger><TooltipContent side="top">{t('chat.mcpStartupFailure.ignore')}</TooltipContent></Tooltip>
  </div>
}

/**
 * 工作树已被自动清理、用户再次发送时出现的还原卡：
 * 检查中只给转圈的禁用按钮；可还原给还原按钮，占用判断沿用发送门禁；无法检查或还原失败换成 destructive 卡与「重试」。
 */
export function WorktreeRestoreCard({ sessionId }: { sessionId: string }) {
  const app = useApplication(), { t } = useCoreMessages()
  const snapshot = useStore(app.workspace.store, state => !!state.sessions.get(sessionId)?.worktree?.cleanupSnapshot)
  const sending = useStore(app.sending.store, state => state.sessions.get(sessionId))
  if (!snapshot || !sending?.restorePrompted) return null
  const { restoreStatus: status, restoring } = sending, unavailable = status === 'unavailable'
  return <div className={cn('surface-card mb-2 rounded-surface border px-3 py-2', unavailable ? 'border-destructive/20 bg-destructive/8' : 'border-border/70 bg-card')} role="status" aria-live="polite">
    <div className="flex items-center gap-3">
      <div className="min-w-0 flex-1 text-xs">
        <span className="font-semibold text-foreground">{t(unavailable ? 'worktree.restoreUnavailableTitle' : 'worktree.restoreCardTitle')}</span>
        <span className="ml-2 text-muted-foreground">{t(unavailable ? 'worktree.restoreUnavailableDescription' : 'worktree.restoreCardDescription')}</span>
      </div>
      {status === 'restorable'
        ? <Button variant="primary" size="md" className={cn(CARD_ACTION, 'gap-1')} disabled={sending.preparing || restoring || sending.transferring} onClick={() => { void app.sending.restore(sessionId) }}>
          {restoring && <IconLoader2 className="size-3.5 animate-spin" />}
          {t(restoring ? 'worktree.restoring' : 'worktree.restoreWorktree')}
        </Button>
        : status === 'checking'
          ? <Button variant="primary" size="md" className="shrink-0 gap-1.5" disabled>
            <IconLoader2 className="size-3.5 animate-spin" />
            {t('worktree.restoreCardChecking')}
          </Button>
          : <Button variant="primary" size="md" className={CARD_ACTION} onClick={() => { void app.sending.inspectRestore(sessionId) }}>{t('worktree.retryRestoreInspection')}</Button>}
    </div>
  </div>
}
