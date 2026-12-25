import { useEffect, useRef } from 'react'
import { useStore } from 'zustand'
import { IconCheck, IconRefresh, IconSettings } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useDeviceName, useRemoteDevice, useSettingFailure } from '@/composables/react/useRemoteDevice'
import { useModelLock, useSessionModel, useSessionValue } from '@/composables/react/useSession'
import { useOptionalShell } from '@/composables/react/useShell'
import { useManagedModelExtension } from '@/lib/managed-provider-registry'
import { useSubscriptionProviders } from '@/lib/subscription-providers'
import { cn } from '@/lib/utils'
import { modelIcon } from '@/services/model-icon.service'
import { modelsOn } from '@/stores/react/workspace'
import type { ProviderEntry, ProviderModel } from '@/types/provider'
import { DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem } from '../ui/DropdownMenu'
import { Spinner } from '../ui/Spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { VIEW_ENTER } from './ModelEffort'
import { ModelProfileCard, ModelTags } from './ModelProfile'

interface RefreshProps {
  state: 'idle' | 'refreshing' | 'refreshed'
  refresh(): Promise<void>
}
const valueOf = (provider: ProviderEntry | undefined, model: ProviderModel | undefined) => `${provider?.name ?? ''}\0${model?.id ?? ''}`

function RefreshModels({ state, refresh }: RefreshProps) {
  const { t } = useCoreMessages(), label = t(state === 'refreshed' ? 'chat.composer.modelsRefreshed' : 'chat.composer.refreshModels')
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <DropdownMenuItem
          aria-label={label}
          className="size-6 justify-center rounded-md p-0 text-muted-foreground"
          onSelect={(event) => {
            event.preventDefault()
            void refresh()
          }}
        >
          {state === 'refreshed' ? <IconCheck /> : <IconRefresh className={state === 'refreshing' ? 'animate-spin' : undefined} />}
        </DropdownMenuItem>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  )
}

/** 一个模型都没有时说明原因：远程设备没连上、它的目录还没到，或确实没有可用的模型（本机的给出去配置的入口）。 */
function NoModels({ device }: { device: string | undefined }) {
  const { workspace } = useApplication(), { t } = useCoreMessages(), shell = useOptionalShell()
  const remote = useRemoteDevice({ device }), name = useDeviceName(remote),
    pending = useStore(workspace.store, (state) => device !== undefined && !state.deviceModels.has(device)),
    offline = device !== undefined && remote?.status.kind !== 'ready'
  return (
    <>
      <div className="flex items-center gap-1.5 px-2 py-1.5 text-xs text-muted-foreground" role="status" data-models-empty>
        {pending && !offline && <Spinner />}
        {pending ? t(offline ? 'chat.composer.deviceModelsOffline' : 'chat.composer.deviceModelsLoading', { device: name }) : t('chat.composer.noModels')}
      </div>
      {device === undefined && shell && (
        <DropdownMenuItem onSelect={() => shell.openSettings('models')}>
          <IconSettings aria-hidden="true" />
          <span>{t('chat.composer.configureModel')}</span>
        </DropdownMenuItem>
      )}
    </>
  )
}

/** 模型菜单的第二页：按服务商分组的模型列表；远程设备上的对话列那台设备的目录。 */
export function ModelList({ sessionId, state, refresh, entering, chosen }: RefreshProps & {
  sessionId: string
  /** 从第一页切过来的：带入场动画，焦点放到选着的模型上。 */
  entering: boolean
  /** 选好了，回到第一页。 */
  chosen(): void
}) {
  const { workspace, identity } = useApplication(), { t } = useCoreMessages()
  const device = useSessionValue(sessionId, (session) => session.device), failed = useSettingFailure(device)
  const providers = useStore(workspace.store, (store) => modelsOn(store, device, sessionId).models.providers),
    customProviders = useStore(identity, (store) => store.customProviders)
  const { provider, model, subscription } = useSessionModel(sessionId), { busy, locked } = useModelLock(sessionId)
  const subscriptions = useSubscriptionProviders(), managed = useManagedModelExtension()
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!entering) return
    // 点的那一行随上一页一起没了，菜单会先把焦点收回自己身上，等它收完再移
    const frame = requestAnimationFrame(() =>
      (list.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? list.current?.querySelector<HTMLElement>('[role="menuitemradio"]'))?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [entering])
  // 只有明确配置了 API Key 的本机通道才标为按 Key 使用，不能误标本地部署或其他托管服务。
  function groupLabel(group: ProviderEntry) {
    const label = group.displayName ?? group.name
    if (device !== undefined || !subscriptions.length) return label
    if (group.subscription) return subscriptions.find((item) => item.provider === group.name)?.pickerLabel() ?? label
    return customProviders.some((item) => item.id === group.name && !item.keyless && item.apiKeyConfigured) ? t('chat.composer.apiKeyProvider', { provider: label }) : label
  }
  async function choose(group: ProviderEntry, candidate: ProviderModel) {
    const saved = await workspace.selectModel(sessionId, { providerName: group.name, model: candidate.id }).catch(() => false)
    if (!saved) failed('chat.composer.modelChangeFailed')
  }
  return (
    <div ref={list} className={entering ? VIEW_ENTER : undefined}>
      <DropdownMenuRadioGroup value={valueOf(provider, model)}>
        {providers.map((group) => (
          <div key={group.name}>
            <div className="flex items-center gap-2 pr-1">
              {/* 上下等距，文字与 24px 的刷新按钮同在 24px 行高里居中，两者中线对齐 */}
              <DropdownMenuLabel className="min-w-0 flex-1 truncate">{groupLabel(group)}</DropdownMenuLabel>
              {group.name === managed?.providerId && <RefreshModels state={state} refresh={refresh} />}
            </div>
            {group.models.map((candidate) => {
              const icon = modelIcon(candidate)
              return (
                <ModelProfileCard key={candidate.id} model={candidate}>
                  <DropdownMenuRadioItem
                    value={valueOf(group, candidate)}
                    textValue={candidate.name}
                    disabled={locked || (busy && group.subscription)}
                    onSelect={(event) => {
                      void choose(group, candidate)
                      // Orchestrator 没有强度可调，选了就收起菜单；其他的回到第一页调强度
                      if (candidate.orchestrator) return
                      event.preventDefault()
                      chosen()
                    }}
                  >
                    {icon && <img src={icon.url} alt="" aria-hidden="true" className={cn('size-4 shrink-0', icon.radiusClass ?? 'rounded-sm', icon.invertInDark && 'dark:invert')} />}
                    <span className="min-w-0 truncate">{candidate.name}</span>
                    <ModelTags model={candidate} />
                  </DropdownMenuRadioItem>
                </ModelProfileCard>
              )
            })}
          </div>
        ))}
      </DropdownMenuRadioGroup>
      {subscription && <subscription.Usage />}
      {busy && (locked || providers.some((group) => group.subscription)) && <p className="px-2 py-1 text-xs text-muted-foreground">{t('chat.composer.subscriptionModelLocked')}</p>}
      {!providers.some((group) => group.models.length) && <NoModels device={device} />}
    </div>
  )
}
