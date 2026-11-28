import type { ModelCatalogView } from '@/services/provider.service'
import type { Session } from '@/types'
import type { PersistenceService } from '@/types/persistence'
import { isModelAvailable, modelLabel, type ModelSelection } from '@/lib/model-selection'
import { appOnly } from '@/lib/session-app'
import type { ShellTipCandidate, ShellTipSource } from './shell-tips'
import { modelsOn, type ReactWorkspace } from './workspace'

/** 本机点过「不再提示」的模型，每项是 `<providerName>\0<modelId>`。 */
const DISMISSED_KEY = 'deprecated-model-tips:dismissed'

/** 产品约束：切换对话后换上的提示先等 300 毫秒再出，快速连切多个对话时卡片不闪。 */
export const DEPRECATED_MODEL_TIP_SETTLE = 300

const modelKey = (selection: ModelSelection) => `${selection.providerName}\0${selection.model}`
const catalogModel = (models: ModelCatalogView, selection: ModelSelection) =>
  models.providers.find(provider => provider.name === selection.providerName)?.models.find(model => model.id === selection.model)
const notRecommended = (model: ReturnType<typeof catalogModel>) => model?.profile?.tags.includes('not_recommended') === true

/**
 * 当前模型带不推荐标识时该引去的模型：账号路由给的默认模型（`routeDefaultSelection`，不是用户上次用的 `defaultSelection`）。
 * 当前模型不是不推荐的，或默认模型没给、不在目录里、自己也不推荐、就是当前模型时为 null，不提示。
 */
export function deprecatedModelTarget(models: ModelCatalogView, current: ModelSelection): { target: ModelSelection; label: string } | null {
  if (!notRecommended(catalogModel(models, current)) || !models.routeDefaultSelection) return null
  const target = { providerName: models.routeDefaultSelection.providerName, model: models.routeDefaultSelection.model }
  const model = catalogModel(models, target)
  if (!model || notRecommended(model) || modelKey(target) === modelKey(current)) return null
  return { target, label: modelLabel(models.providers, target) }
}

/**
 * 会话此刻用的模型（同输入框的模型按钮）；目录还不够判定时为 null。会话记着的模型还不在目录里时多半是账号的模型路由
 * 还没拉到（本机第三方提供方的目录先到），这时不拿回落的模型判定。
 */
function sessionModel(state: ReturnType<ReactWorkspace['store']['getState']>, session: Session): ModelSelection | null {
  if (session.device !== undefined && !state.deviceModels.has(session.device)) return null
  const { models, selection } = modelsOn(state, session.device)
  if (session.selectedProviderName && session.selectedModel) {
    return isModelAvailable(models.providers, session.selectedProviderName, session.selectedModel) ? { providerName: session.selectedProviderName, model: session.selectedModel } : null
  }
  return selection.providerName && selection.model ? selection : null
}

export interface DeprecatedModelTipPort {
  workspace: Pick<ReactWorkspace, 'store' | 'selectModel'>
  /** 主对话此刻在屏幕上：对话页、没开设置与功能视图、主列显示着当前会话。 */
  visible(): boolean
  subscribeVisible(listener: () => void): () => void
  persistence: Pick<PersistenceService, 'get' | 'set'>
  /** 「立即切换」没成功。 */
  failed(session: Session, error: unknown): void
  warn(message: string, error: unknown): void
}

/**
 * 这次停留在当前对话上的判定，切到别的对话（含新对话）就重来：
 * - `pending`：目录还不够判定（会话记着的模型或路由给的默认模型还没到），等它们到；
 * - `open`：进入时用的是不推荐的模型，且有可引去的默认模型；停留中模型换了（用户自己选的、刚点了「立即切换」）就关上；
 * - `closed`：进入时模型正常，或这次已经关掉了。停留中模型列表在后台刷新、用户在这里手动选了不推荐的模型都不再提示。
 */
type Visit = { sessionId: string; state: 'pending' | 'closed' } | { sessionId: string; state: 'open'; model: string }

/**
 * 不推荐模型提示：应用启动或切换对话时，主对话用的模型带不推荐标识，就提示切到账号路由给的默认模型。
 * 「不再提示」按模型记在本机；Esc 只关这次停留；「立即切换」把当前对话换到默认模型。
 */
export function createDeprecatedModelTip(port: DeprecatedModelTipPort) {
  const { workspace } = port
  const listeners = new Set<() => void>()
  let visit: Visit | null = null, dismissed = new Set<string>(), loaded = false, disposed = false
  const notify = () => { for (const listener of [...listeners]) listener() }

  function update() {
    if (disposed) return
    const state = workspace.store.getState(), id = state.currentSessionId, session = id ? state.sessions.get(id) : undefined
    if (!id || !session) visit = null
    else {
      if (visit?.sessionId !== id) visit = { sessionId: id, state: 'pending' }
      const current = sessionModel(state, session), { models } = modelsOn(state, session.device)
      const route = models.routeDefaultSelection
      if (visit.state === 'pending' && current && route && isModelAvailable(models.providers, route.providerName, route.model)) {
        visit = deprecatedModelTarget(models, current) ? { sessionId: id, state: 'open', model: modelKey(current) } : { sessionId: id, state: 'closed' }
      } else if (visit.state === 'open' && (!current || modelKey(current) !== visit.model)) visit = { sessionId: id, state: 'closed' }
    }
    notify()
  }
  function close(sessionId: string) {
    if (visit?.sessionId === sessionId) visit = { sessionId, state: 'closed' }
    notify()
  }
  function dismiss(model: string) {
    dismissed = new Set(dismissed).add(model)
    void port.persistence.set(DISMISSED_KEY, [...dismissed]).catch(error => { if (!disposed) port.warn('failed to save dismissed deprecated model tips', error) })
  }

  const source: ShellTipSource = {
    settleDelay: DEPRECATED_MODEL_TIP_SETTLE,
    peek(): ShellTipCandidate | null {
      if (!loaded || visit?.state !== 'open' || dismissed.has(visit.model) || !port.visible()) return null
      const state = workspace.store.getState(), { sessionId, model } = visit, session = state.sessions.get(sessionId)
      // 只读的会话（归档预览、外部应用的会话）没有输入框，也就没有模型按钮可指。
      if (!session || state.currentSessionId !== sessionId || session.archived || appOnly(session)) return null
      const current = sessionModel(state, session)
      const found = current && modelKey(current) === model ? deprecatedModelTarget(modelsOn(state, session.device).models, current) : null
      if (!found) return null
      return {
        tip: {
          key: `deprecated-model:${sessionId}:${model}`, anchor: 'composer:model', side: 'top',
          label: 'featureTips.deprecatedModel.label', description: 'featureTips.deprecatedModel.description', params: { model: found.label },
          dismissLabel: 'featureTips.deprecatedModel.dismiss', actionLabel: 'featureTips.deprecatedModel.action',
        },
        dismiss: () => { dismiss(model); close(sessionId) },
        escape: () => close(sessionId),
        // 先关上：切换被拒（如对话正在操作中）时这次停留也不再出；切换失败照输入框的说法提示。
        act: () => { close(sessionId); void workspace.selectModel(sessionId, found.target).catch(error => { if (!disposed) port.failed(session, error) }) },
      }
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const unsubscribes = [workspace.store.subscribe(update), port.subscribeVisible(notify)]
  update()

  return {
    source,
    async start() {
      try {
        const saved = await port.persistence.get<unknown>(DISMISSED_KEY, [])
        if (disposed) return
        dismissed = new Set(Array.isArray(saved) ? saved.filter((item): item is string => typeof item === 'string') : [])
      } catch (error) {
        // 读不到就这次不出，下次启动再试：宁可漏出，也不对点过「不再提示」的模型再提示。
        if (!disposed) port.warn('failed to load dismissed deprecated model tips', error)
        return
      }
      loaded = true
      notify()
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const unsubscribe of unsubscribes) unsubscribe()
      listeners.clear()
    },
  }
}
