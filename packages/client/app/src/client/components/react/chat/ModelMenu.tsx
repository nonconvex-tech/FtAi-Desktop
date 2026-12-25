import { memo, useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { IconChevronDown } from '@tabler/icons-react'
import type { SubscriptionProvider } from '@ftai/plugin-sdk-internal/app'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSettingFailure } from '@/composables/react/useRemoteDevice'
import { useSessionModel, useSessionValue } from '@/composables/react/useSession'
import { isManagedProvider } from '@/lib/managed-providers'
import { EFFORT_LABELS, EFFORTS } from '@/lib/model-selection'
import { modelsOn } from '@/stores/react/workspace'
import type { ActiveChatReasoningEffort } from '@/types'
import type { ProviderModel } from '@/types/provider'
import { Button } from '../ui/Button'
import { ModelEffort } from './ModelEffort'
import { ModelList } from './ModelList'
import { ToolbarMenu, type ToolbarMenuEvents } from './ToolbarMenu'

/** 可选的推理强度与此刻生效的一档；没得选（Orchestrator、只有一档）时 `options` 为空。 */
function effortChoice(model: ProviderModel | undefined, subscription: SubscriptionProvider | undefined, requested: ActiveChatReasoningEffort) {
  // 订阅只展示服务商允许选择的档位
  const options = !model || model.orchestrator ? [] : subscription ? EFFORTS.filter((value) => model.reasoningEfforts.includes(value)) : EFFORTS
  return {
    options: options.length > 1 ? options : [],
    value: options.includes(requested) ? requested : options.find((value) => value === model?.defaultReasoningEffort) ?? options[0] ?? requested,
  }
}

/** 手动刷新模型列表。放在菜单外面：刷新途中收起菜单再打开，进度还在。 */
function useModelRefresh(sessionId: string) {
  const { composer } = useApplication(), device = useSessionValue(sessionId, (session) => session.device), failed = useSettingFailure(device)
  const [state, setState] = useState<'idle' | 'refreshing' | 'refreshed'>('idle')
  const gone = useRef(false)
  useEffect(() => {
    gone.current = false
    return () => { gone.current = true }
  }, [])
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))
  async function refresh() {
    if (state === 'refreshing') return
    setState('refreshing')
    const started = performance.now()
    try {
      await composer.refreshModels(true, device)
    } catch {
      setState('idle')
      if (!gone.current) failed('chat.composer.refreshModelsFailed')
      return
    }
    // 图标一秒转一圈，转满整圈再换成对勾
    const elapsed = performance.now() - started
    await wait(Math.ceil(elapsed / 1000) * 1000 - elapsed)
    setState('refreshed')
    await wait(1500)
    setState((current) => (current === 'refreshed' ? 'idle' : current))
  }
  return { state, refresh }
}

/** 模型与推理强度。按钮只显示当前选择；菜单先是强度，点模型名换到模型列表。 */
export const ModelMenu = memo(function ModelMenu({ sessionId, onOpenChange }: ToolbarMenuEvents & { sessionId: string }) {
  const { workspace, composer } = useApplication(), { t } = useCoreMessages()
  const { provider, model, subscription } = useSessionModel(sessionId),
    device = useSessionValue(sessionId, (session) => session.device),
    sideChat = useSessionValue(sessionId, (session) => session.ephemeralKind === 'sideChat'),
    requested = useStore(workspace.store, (state) => state.sessions.get(sessionId)?.reasoningEffort ?? state.defaultEffort),
    providers = useStore(workspace.store, (state) => modelsOn(state, device, sessionId).models.providers),
    // 选过的模型不在目录里了；远程设备的目录还没到时不算
    lost = useStore(workspace.store, (state) => {
      const session = state.sessions.get(sessionId)
      return !model && !!(session?.selectedProviderName || session?.selectedModel) && (device === undefined || state.deviceModels.has(device))
    })
  const failed = useSettingFailure(device), refresh = useModelRefresh(sessionId)
  const effort = effortChoice(model, subscription, requested)
  // null 是刚打开、还没切换过：有强度可调就先看强度，没有的（Orchestrator、还没有模型）直接是列表
  const [switched, setSwitched] = useState<'effort' | 'models' | null>(null)
  const view = model && (switched ?? (model.orchestrator ? 'models' : 'effort')) === 'effort' ? 'effort' : 'models'
  function openChanged(open: boolean) {
    if (open) {
      setSwitched(null)
      void composer.refreshModels(false, device).catch(() => failed('chat.composer.refreshModelsFailed'))
    }
    onOpenChange(open)
  }
  const tagged = view === 'models' && providers.some((group) => group.models.some((item) => item.profile?.tags.length))
  return (
    <ToolbarMenu
      align="end"
      label={t('chat.composer.chooseModel')}
      // 用量入口和标识都需要行内空间
      className={subscription || tagged ? 'w-80' : 'w-60'}
      onOpenChange={openChanged}
      trigger={
        <Button
          variant="ghost"
          size="sm"
          className="min-w-0 max-w-80"
          aria-label={t('chat.composer.chooseModel')}
          // 主对话的模型按钮是不推荐模型提示的锚点（stores/react/deprecated-model-tip.ts）；侧边对话不提示。
          data-feature-tip={sideChat ? undefined : 'composer:model'}
        >
          {provider && model ? (
            <>
              {/* 工具条只留服务商名称，完整计费方式在分组和用量行说明，避免挤掉模型名。 */}
              {!isManagedProvider(provider.name) && <span className="min-w-0 truncate">{provider.displayName ?? provider.name} /</span>}
              <span className="min-w-0 truncate text-foreground">{model.name || model.id}</span>
            </>
          ) : (
            <span className="text-foreground">
              {t(lost ? 'chat.composer.reselectModel' : providers.some((group) => group.models.length) ? 'chat.composer.selectModel' : 'chat.composer.noModels')}
            </span>
          )}
          {effort.options.length > 0 && <span className="composer-toolbar-detail shrink-0">{t(EFFORT_LABELS[effort.value])}</span>}
          <IconChevronDown />
        </Button>
      }
    >
      {(close) => view === 'effort'
        ? <ModelEffort key="effort" sessionId={sessionId} {...effort} entering={switched !== null} close={close} chooseModel={() => setSwitched('models')} />
        : <ModelList key="models" sessionId={sessionId} {...refresh} entering={switched !== null} chosen={() => setSwitched('effort')} />}
    </ToolbarMenu>
  )
})
