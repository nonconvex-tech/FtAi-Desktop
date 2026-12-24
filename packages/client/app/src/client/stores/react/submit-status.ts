import type { StoreApi } from 'zustand/vanilla'
import { resolveModelSelection } from '@/lib/model-selection'
import type { createChat } from './chat'
import type { createComposer } from './composer'
import type { createSendGate } from './send-gate'
import { modelsOn, type ReactWorkspace } from './workspace'

/** 会话此刻不能开始新一轮的原因；同时有几个时，按这里的先后只说第一个。 */
export type SendBlocker = 'offline' | 'worktreeRecovery' | 'worktreeRestore' | 'worktreeFailed' | 'worktreeSetup' | 'unavailable'
/**
 * 在输入框里按下发送会怎样。按钮、提示、占位文字与回车都只看它。
 * - `send`、`queue`、`steer`、`goal`：能发，分别是新一轮、排队、插话、开始 Goal。
 * - `preparing`：上一份还在等发送前的准备，按钮是取消；`running`、`stopping`：在运行且框里是空的，按钮是停止。
 * - 其余是不能发的原因。
 */
export type SubmitStatus = 'send' | 'queue' | 'steer' | 'goal' | 'preparing' | 'running' | 'stopping' | SendBlocker | 'empty' | 'noModel' | 'subscriptionGoal'
const SENDABLE: ReadonlySet<SubmitStatus> = new Set(['send', 'queue', 'steer', 'goal'])

export interface AvailabilityHost {
  ready(): boolean
  /** 会话所在的远程设备连着；本机会话总是 true。 */
  deviceReady?(id: string): boolean
  modelsLoaded?(): boolean
  /** 上面几项的结果可能变了。 */
  subscribe?(listener: () => void): () => void
}

/** 会话能不能开始新一轮、输入框按下发送会怎样，只在这里判断；界面订阅结果，发送流程用同一份判断拦截。 */
export function createSubmitStatus(workspace: ReactWorkspace, chat: ReturnType<typeof createChat>, composer: ReturnType<typeof createComposer>, gate: ReturnType<typeof createSendGate>,
  progress: StoreApi<{ sessions: ReadonlyMap<string, { preparing: boolean; restorePrompted: boolean }> }>, host: AvailabilityHost & { locked(id: string): boolean }) {
  /** 会话在、没归档、没在交接工作树，也没有别的操作占着。 */
  function reachable(id: string) {
    const session = workspace.getSession(id)
    return host.ready() && !!session && !session.archived && !session.worktree?.handoff && !workspace.store.getState().operatingSessionIds.has(id)
  }
  /** 不能开始新一轮的第一个原因；`except` 是这次操作正要解决的那个。 */
  function blocker(id: string, except?: SendBlocker): SendBlocker | null {
    const session = workspace.getSession(id), state = workspace.store.getState(), run = chat.store.getState().sessions.get(id)
    const blocked: Record<SendBlocker, boolean> = {
      offline: host.deviceReady?.(id) === false,
      worktreeRecovery: !!session?.worktree?.handoff?.failure,
      worktreeRestore: !!progress.getState().sessions.get(id)?.restorePrompted,
      worktreeFailed: !!session?.worktreeCreationFailure,
      worktreeSetup: state.settingUpWorktreeIds.has(id),
      unavailable: !reachable(id) || !state.ready || (!!session?.projectId && state.blockedProjects.has(session.projectId))
        || run?.history !== 'loaded' || run.stopping || isOccupied(id),
    }
    return (Object.keys(blocked) as SendBlocker[]).find(reason => blocked[reason] && reason !== except) ?? null
  }
  function isOccupied(id: string) { return host.locked(id) || gate.store.getState().sessions.has(id) }
  function status(id: string): SubmitStatus {
    const run = chat.store.getState().sessions.get(id), running = mode(id) !== 'send', goal = !!workspace.drafts.get(id).draftGoal
    // 建工作树有自己的说明，进了运行就归运行态，都不算在等准备
    if (gate.store.getState().sessions.has(id) || (progress.getState().sessions.get(id)?.preparing && !running && !workspace.store.getState().settingUpWorktreeIds.has(id))) return 'preparing'
    if (running && !composer.hasPayload(id)) return run?.stopping ? 'stopping' : 'running'
    const blocked = blocker(id)
    if (blocked) return blocked
    if (goal && !hasSelectedModel(id, false) && hasSelectedModel(id)) return 'subscriptionGoal'
    if (goal ? !composer.hasTextContent(id) : !composer.hasPayload(id)) return 'empty'
    if (!hasSelectedModel(id)) return 'noModel'
    if (!goal) return mode(id)
    return running || workspace.getSession(id)?.ephemeralKind ? 'unavailable' : 'goal'
  }
  function canStart(id: string) { return !blocker(id) && mode(id) === 'send' }
  function mode(id: string): 'send' | 'queue' | 'steer' {
    const state = chat.store.getState().sessions.get(id)
    return state?.running || state?.queue.running ? workspace.store.getState().queueModeEnabled ? 'queue' : 'steer' : 'send'
  }
  function hasSelectedModel(id: string, explicit = true) {
    const state = workspace.store.getState(), session = workspace.getSession(id)
    if (!session) return false
    const scope = modelsOn(state, session.device, id)
    const selection = resolveModelSelection(
      scope.models.providers,
      { providerName: session.selectedProviderName, model: session.selectedModel },
      scope.selection,
    )
    return !!selection.model && (explicit || !scope.models.providers.find(provider => provider.name === selection.providerName)?.subscription)
  }
  /** 会话能不能开始新一轮变了；不含草稿，打字不触发。 */
  function onAvailabilityChange(listener: () => void) {
    const stops = [workspace.store, chat.store, gate.store, progress].map(source => source.subscribe(listener))
    if (host.subscribe) stops.push(host.subscribe(listener))
    return () => stops.forEach(stop => stop())
  }
  return {
    status, blocker, canStart, mode, reachable, hasSelectedModel, isOccupied, onAvailabilityChange,
    onStatusChange(listener: () => void) {
      const stops = [onAvailabilityChange(listener), workspace.drafts.store.subscribe(listener)]
      return () => stops.forEach(stop => stop())
    },
    canSubmit: (id: string) => SENDABLE.has(status(id)),
    /** 本机一个模型都没配：输入框上方给出配置入口，发送按钮说明先去配置。 */
    noModels(id: string) {
      const session = workspace.getSession(id)
      return !!session && !session.device && host.modelsLoaded?.() === true && !modelsOn(workspace.store.getState(), undefined, id).models.providers.some(group => group.models.length)
    },
  }
}
