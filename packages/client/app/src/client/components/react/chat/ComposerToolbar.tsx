import { onRemoteDevice } from '@/lib/session-location'
import { FeatureComposerToolbar } from './FeatureComposer'
import { Fragment, memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { useRemoteUnsupported } from '@/composables/react/useRemoteDevice'
import { RemoteUnsupported } from './RemoteUnsupported'
import { useDeviceName, useRemoteDevice } from '@/composables/react/useRemoteDevice'
import { useStore } from 'zustand'
import * as Slider from '@radix-ui/react-slider'
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu'
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconDatabase,
  IconMinus,
  IconPaperclip,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconShield,
  IconShieldCheck,
  IconShieldExclamation,
  IconTarget,
  IconUserCircle,
  IconX,
} from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import {
  effectiveDataSelections,
  sourceSelection,
} from '@/stores/react/composer-data'
import { modelLabel as formatModelLabel, modelPermission, resolveModelSelection } from '@/lib/model-selection'
import { isManagedProvider } from '@/lib/managed-providers'
import { useManagedModelExtension } from '@/lib/managed-provider-registry'
import { useSubscriptionProviders } from '@/lib/subscription-providers'
import { modelIcon } from '@/services/model-icon.service'
import { ModelProfileCard, ModelTags } from './ModelProfile'
import { noAgentPresets, presetDescription, presetName, presetsSelectable } from '@/stores/react/agent-presets'
import { modelsOn } from '@/stores/react/workspace'
import type {
  ActiveChatReasoningEffort,
  DataSourceSelection,
  PermissionMode,
  Session,
  SessionDraft,
} from '@/types'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { Switch } from '../ui/Switch'
import { Spinner } from '../ui/Spinner'
import { MENU_INDICATOR } from '../ui/menu-styles'
import { SendControls } from './SendControls'
import { ContextProgress } from './ContextProgress'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from '../ui/DropdownMenu'

// 数据菜单的源行要三态（全选、部分、未选）并双向 sticky，基础勾选项只有两态，所以源行用原语自己画；
// 标记与分类行（基础勾选项）共用右侧槽位 MENU_INDICATOR：全选为对勾、部分为短横、未选为空，整份菜单只有一种多选标记。
// 行高 h-7（1.75rem）：源行双向 sticky 的偏移按 DATA_ROW_REM 累加，两者必须一致。
const DATA_ROW_REM = 1.75
const dataRow =
  'group relative flex h-7 cursor-default select-none items-center gap-2 pl-2.5 pr-8 text-sm outline-none data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50'
// 视图切换时新视图从上方淡入；打开菜单时已有浮层自身的动画，不再叠加。
const viewEnter = 'animate-in fade-in-0 slide-in-from-top-2 duration-200 motion-reduce:animate-none'
const efforts = ['low', 'medium', 'high', 'xhigh'] as const
const effortKeys = ['effortLow', 'effortMedium', 'effortHigh', 'effortXHigh']
const permissionKeys = {
  request: 'requestApproval',
  autoReview: 'autoReview',
  full: 'fullAccess',
} as const
const permissionIcons = {
  request: IconShield,
  autoReview: IconShieldCheck,
  full: IconShieldExclamation,
}
export type ComposerMenu = 'add' | 'model' | 'preset' | 'permission' | 'batch' | null
export type ComposerToolbarSession = Pick<Session, 'id' | 'pending' | 'ephemeralKind' | 'selectedProviderName' | 'selectedModel' | 'reasoningEffort' | 'serviceTier' | 'batchDeadlineMinutes' | 'permissionMode' | 'dataSourceSelections' | 'webSearchEnabled' | 'device' | 'agentPreset'> & Pick<SessionDraft, 'draftGoal'>

/** 菜单只消费工具栏字段，正文增量不能反复触发菜单项的文本同步 effect。 */
export const ComposerToolbar = memo(function ComposerToolbar({
  session,
  menu,
  setMenu,
  attach,
}: {
  session: ComposerToolbarSession
  menu: ComposerMenu
  setMenu: (value: ComposerMenu) => void
  attach: () => void
}) {
  const application = useApplication(), { workspace, composer, chat, identity, foundation } = application,
    shell = useOptionalShell(),
    { t } = useCoreMessages(),
    unsupported = useRemoteUnsupported(session),
    device = useRemoteDevice(session),
    deviceName = useDeviceName(device)
  // 远程会话的设备此刻没连上：模型目录读不到、改设置也送不过去，失败时按这个说，不说成通用的「保存失败」
  const deviceOffline = session.device !== undefined && device?.status.kind !== 'ready'
  // 远程设备的模型目录还没到（连上后第一次推送之前）：与「这台设备确实没有可用模型」分开说
  const catalogPending = useStore(workspace.store, (state) => session.device !== undefined && !state.deviceModels.has(session.device))
  // 远程会话列的是那台设备的模型目录
  const models = useStore(workspace.store, (state) => modelsOn(state, session.device, session.id).models),
    fallback = useStore(workspace.store, (state) => modelsOn(state, session.device, session.id).selection),
    defaultEffort = useStore(workspace.store, (state) => state.defaultEffort)
  const webBusy = useStore(workspace.store, (state) =>
    state.updatingSettings.has(session.id + ':webSearchEnabled'),
  )
  const sources = useStore(composer.store, (state) => state.sources),
    enablement = useStore(composer.store, (state) => state.enablement),
    showContextUsage = useStore(composer.store, (state) => state.showContextUsage),
    internal = useStore(identity, (state) => state.account?.internal === true),
    // 联网搜索以 FtAi 账号发出：登录了就能用，与会话选的模型无关（宿主插件 web-search 同样按登录态开放工具）。
    // 联网搜索依赖登录态（与后端 web-search 的 signed_in 判据一致）；未登录时静默隐藏。
    webSearchSupported = useStore(identity, (state) => Boolean(state.account?.user))
  const busy = useStore(
    chat.store,
    (state) => !!(state.sessions.get(session.id)?.running || state.sessions.get(session.id)?.queue.running),
  )
  // Agent 预设：只在还没建的新对话里、有两个以上预设时给出选择；建立时随会话交给宿主，之后不能换
  const presetRoster = useStore(
    application.agentPresets?.store ?? noAgentPresets,
    (state) => state.roster,
  )
  const presetChoice =
    session.pending && !onRemoteDevice(session) && presetsSelectable(presetRoster)
      ? presetRoster
      : null
  const chosenPreset = presetChoice
    ? (presetChoice.presets.find((row) => row.id === (session.agentPreset ?? presetChoice.defaultId)) ??
      presetChoice.presets[0]!)
    : null
  const selection = resolveModelSelection(
    models.providers,
    {
      providerName: session.selectedProviderName,
      model: session.selectedModel,
    },
    fallback,
  )
  const provider = models.providers.find(
      (item) => item.name === selection.providerName,
    ),
    model = provider?.models.find((item) => item.id === selection.model)
  // Orchestrator 项没有可选的推理强度：触发器上不显示强度，菜单直接进模型列表。
  const orchestrator = !!model?.orchestrator
  const batchAvailable = true
  const batchEnabled = session.serviceTier === 'ft_batch'
  const batchDeadlineMinutes = session.batchDeadlineMinutes ?? 60
  const [customDeadlineDraft, setCustomDeadlineDraft] = useState(String(batchDeadlineMinutes))
  const [customDeadlineInvalid, setCustomDeadlineInvalid] = useState(false)
  const [customDeadlineEditing, setCustomDeadlineEditing] = useState(false)
  const batchDeadlineValue = batchEnabled
    ? [30, 60, 120].includes(batchDeadlineMinutes) ? String(batchDeadlineMinutes) : 'custom'
    : undefined
  const subscriptions = useSubscriptionProviders()
  const subscription = provider?.subscription ? subscriptions.find(item => item.provider === provider.name) : undefined
  // 运行中宿主会固定订阅来源。若当前路由已撤下，也不能利用「暂无选择」绕开固定来源。
  const activeSubscription = busy && !session.device && (provider?.subscription || subscriptions.some(item => item.provider === session.selectedProviderName))
  const customProviders = useStore(identity, state => state.customProviders)
  const hasModels = models.providers.some((group) => group.models.length)
  const needsReselection = !model && !!(session.selectedProviderName || session.selectedModel) && !catalogPending
  // 订阅只展示服务商允许选择的档位；某些模型不支持思考强度，仍需能查看用量。
  const selectableEfforts = subscription ? efforts.filter(value => model?.reasoningEfforts.includes(value)) : efforts
  const adjustable = selectableEfforts.length > 1
  const showEffort = !!model && !orchestrator && adjustable
  const requestedEffort = session.reasoningEffort ?? defaultEffort
  const effort = selectableEfforts.includes(requestedEffort) ? requestedEffort
      : selectableEfforts.find(value => value === model?.defaultReasoningEffort) ?? selectableEfforts[0] ?? requestedEffort,
    [displayEffort, setDisplayEffort] =
      useState<ActiveChatReasoningEffort>(effort)
  const [view, setView] = useState<'effort' | 'models'>('effort'),
    [viewSwitched, setViewSwitched] = useState(false),
    [refreshState, setRefreshState] = useState<
      'idle' | 'refreshing' | 'refreshed'
    >('idle')
  const refreshActive = useRef(false),
    refreshTimers = useRef<ReturnType<typeof setTimeout>[]>([]),
    viewFrame = useRef(0),
    requestedFocus = useRef<HTMLElement | null>(null),
    alive = useRef(true),
    slider = useRef<HTMLSpanElement>(null),
    toggle = useRef<HTMLDivElement>(null),
    list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      refreshTimers.current.forEach(clearTimeout)
      cancelAnimationFrame(viewFrame.current)
    }
  }, [])
  useEffect(() => {
    setDisplayEffort(effort)
  }, [effort])
  useEffect(() => {
    if (menu !== 'model') return
    const frame = requestAnimationFrame(() =>
      slider.current?.focus({ preventScroll: true }),
    )
    void composer
      .refreshModels(false, session.device)
      .catch(() => failed('chat.composer.refreshModelsFailed'))
    return () => cancelAnimationFrame(frame)
    // failed 只读当下的设备状态与语言，不作依赖：设备状态变了不该再刷一次
  }, [menu, composer, session.device])
  /** 失败提示说具体哪件事没成；远程设备没连上时统一说设备没响应、设置没变。 */
  function failed(key: string) {
    foundation.notices.showNotice('error', deviceOffline ? t('chat.composer.deviceNotResponding', { device: deviceName }) : t(key))
  }
  const notify = (accepted: boolean) => {
    if (!accepted) failed('shell.preferenceSaveFailed')
  }
  const notifyAs = (key: string) => (accepted: boolean) => {
    if (!accepted) failed(key)
  }
  const permission = modelPermission(provider, session.permissionMode),
    Shield = permissionIcons[permission]
  const visibleSources = sources.filter(
    (source) =>
      (internal || source.visibility !== 'internal') &&
      sourceSelection(source, enablement),
  )
  const sourceName = (source: (typeof sources)[number]) =>
    (
      source.locales[foundation.messages.locale()] ??
      source.locales['zh-CN'] ??
      source.locales['en-US'] ??
      Object.values(source.locales)[0]
    )?.name ?? source.id
  const effective = effectiveDataSelections(
    visibleSources,
    enablement,
    session.dataSourceSelections ?? [],
  )
  const replaceSource = (
    sourceId: string,
    value: DataSourceSelection | null,
  ) => {
    const rest = (
      workspace.getSession(session.id)?.dataSourceSelections ?? []
    ).filter((item) => item.sourceId !== sourceId)
    void workspace
      .setDataSelections(session.id, value ? [...rest, value] : rest)
      .then(notify)
  }
  function changeView(value: 'effort' | 'models') {
    setView(value)
    setViewSwitched(true)
    cancelAnimationFrame(viewFrame.current)
    viewFrame.current = requestAnimationFrame(() => {
      if (alive.current)
        value === 'effort'
          ? slider.current?.focus({ preventScroll: true })
          : (
              list.current?.querySelector<HTMLElement>(
                '[aria-checked="true"]',
              ) ??
              list.current?.querySelector<HTMLElement>('[role="menuitemradio"]')
            )?.focus({ preventScroll: true })
    })
  }
  // 刷新反馈按整圈收尾；卸载后不更新视图，尚未触发的计时器统一回收。
  function refreshModels() {
    if (refreshActive.current) return
    refreshActive.current = true
    setRefreshState('refreshing')
    const started = performance.now()
    void composer
      .refreshModels(true, session.device)
      .then(() => {
        if (!alive.current) return
        const elapsed = performance.now() - started
        refreshTimers.current.push(
          setTimeout(
            () => {
              if (!alive.current) return
              refreshActive.current = false
              setRefreshState('refreshed')
              refreshTimers.current.push(
                setTimeout(() => {
                  if (alive.current) setRefreshState('idle')
                }, 1500),
              )
            },
            Math.ceil(elapsed / 1000) * 1000 - elapsed,
          ),
        )
      })
      .catch(() => {
        if (alive.current) {
          refreshActive.current = false
          setRefreshState('idle')
          failed('chat.composer.refreshModelsFailed')
        }
      })
  }
  function dropdown(
    name: Exclude<ComposerMenu, null>,
    trigger: ReactNode,
    children: ReactNode,
    className: string,
    align: 'start' | 'end' = 'start',
    label?: string,
  ) {
    return (
      <DropdownMenu
        open={menu === name}
        onOpenChange={(open) => {
          if (open) {
            requestedFocus.current = null
            if (name === 'batch') {
              setCustomDeadlineDraft(String(batchDeadlineMinutes))
              setCustomDeadlineInvalid(false)
              setCustomDeadlineEditing(batchDeadlineValue === 'custom')
            }
            // 每次打开都从强度视图开始（Orchestrator 没有强度、目录里一个模型都没有时要说明原因，都从模型列表开始），且不带视图切换动画。
            if (name === 'model') {
              setView(!model || orchestrator ? 'models' : 'effort')
              setViewSwitched(false)
            }
          }
          setMenu(open ? name : null)
        }}
      >
        <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align={align}
          className={className}
          aria-label={label}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const target = requestedFocus.current
            requestedFocus.current = null
            if (target?.isConnected) { target.focus({ preventScroll: true }); return }
            // 沿用工具控件关闭后不留焦点的规则，但不能夺走用户刚移回编辑器或其他页面的焦点。
            const active = document.activeElement
            if (
              active instanceof HTMLElement &&
              active.closest('[data-composer]') &&
              !active.matches('[data-composer-editor]')
            )
              active.blur()
          }}
          onFocusOutside={(event) => {
            const target = event.detail.originalEvent.target
            if (
              target instanceof HTMLElement &&
              target.matches('[data-composer-editor]')
            ) {
              // 先让 FocusScope 完成卸载，再回到用户指定的编辑器，避免被旧菜单的焦点约束拉回。
              requestedFocus.current = target
              setMenu(null)
            }
          }}
        >
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }
  // 只有明确配置了 API Key 的本机通道才标为按 Key 使用，不能误标本地部署或其他托管服务。
  function pickerLabel(group: (typeof models.providers)[number]) {
    const label = group.displayName ?? group.name
    if (session.device !== undefined || !subscriptions.length) return label
    if (group.subscription) return subscriptions.find(item => item.provider === group.name)?.pickerLabel() ?? label
    return customProviders.some(item => item.id === group.name && !item.keyless && item.apiKeyConfigured)
      ? t('chat.composer.apiKeyProvider', { provider: label }) : label
  }
  const managedExt = useManagedModelExtension(),
    managed = isManagedProvider(selection.providerName),
    // 完整计费方式在分组和用量行说明。工具条只留服务商名称，避免挤掉模型名。
    providerLabel = provider?.displayName ?? selection.providerName,
    modelName = model && (model.name || model.id),
    modelLabel = modelName
      ? formatModelLabel(models.providers, selection)
      : t(needsReselection ? 'chat.composer.reselectModel' : hasModels ? 'chat.composer.selectModel' : 'chat.composer.noModels'),
    effortLabel = (value: ActiveChatReasoningEffort) =>
      t('chat.composer.' + effortKeys[Math.max(0, efforts.indexOf(value))]),
    webSearchEnabled = session.webSearchEnabled === true,
    goalDraft = session.draftGoal && session.ephemeralKind !== 'sideChat',
    // 远程设备上的会话：附件与联网搜索、数据源、插件工具条收起；权限预设随第一条消息给出，之后那台设备不让改
    remote = onRemoteDevice(session),
    permissionLocked = remote && !session.pending
  const addButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={t('chat.composer.addContent')}
    >
      <IconPlus />
    </Button>
  )
  function updateCustomDeadline(value: string) {
    const minutes = Number(value.trim())
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) {
      setCustomDeadlineInvalid(true)
      return
    }
    setCustomDeadlineInvalid(false)
    workspace.updateLocal(session.id, {
      serviceTier: 'ft_batch',
      batchDeadlineMinutes: minutes,
    })
  }
  return (
    <div className="composer-toolbar flex min-h-8 items-center justify-between gap-2 px-2 pb-2 pt-0.5">
      <div className="flex items-center gap-0.5 text-muted-foreground">
        {remote ? <RemoteUnsupported reason={unsupported('attachments')!}>{addButton}</RemoteUnsupported> : dropdown(
          'add',
          addButton,
          <>
            <DropdownMenuItem
              onSelect={() => {
                setMenu(null)
                attach()
              }}
            >
              <IconPaperclip />
              <span>{t('chat.composer.attachFile')}</span>
            </DropdownMenuItem>
            {/* 数据源勾选收在「+」的二级菜单里，勾选的作用不变（模型按需查询）；有勾选时行尾显示数量。远程设备上整个「+」不可用。 */}
            {!!visibleSources.length && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger
                  aria-label={t(
                    effective.length
                      ? 'chat.composer.dataMenuWithCount'
                      : 'chat.composer.dataMenu',
                    { count: effective.length },
                  )}
                >
                  <IconDatabase />
                  <span className="min-w-0 flex-1 truncate">{t('chat.composer.dataMenu')}</span>
                  {effective.length > 0 && (
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground" aria-hidden="true">
                      {effective.length}
                    </span>
                  )}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent
                  className="flex w-80 flex-col overflow-hidden p-0"
                  aria-label={t('chat.composer.dataMenu')}
                >
                  {/* 上下 4px 留白放在滚动容器外层：sticky 的 top/bottom 以滚动容器内容盒为准，
                      留白若给滚动容器，正在滚动的行会从两摞外侧漏出来；页脚固定在滚动区之外。 */}
                  <div className="flex min-h-0 flex-1 flex-col py-1">
                    {/* 不画滚动条：8px thumb 会压住行尾的条目数，底摞的源行本身已经提示下面还有内容 */}
                    <div className="scrollbar-none min-h-0 flex-1 overflow-y-auto overscroll-contain">
                      {visibleSources.map((source, index) => {
                        const allowed = sourceSelection(source, enablement)!,
                          categories = source.categories.filter(
                            (category) =>
                              !allowed.categoryIds ||
                              allowed.categoryIds.includes(category.id),
                          ),
                          selected = effective.find(
                            (item) => item.sourceId === source.id,
                          )
                        const ids = new Set(
                            selected?.categoryIds ??
                              (selected
                                ? categories.map((category) => category.id)
                                : []),
                          ),
                          checked = categories.length
                            ? ids.size === categories.length
                              ? true
                              : ids.size
                                ? 'indeterminate'
                                : false
                            : !!selected
                        return (
                          <Fragment key={source.id}>
                            {index > 0 && <DropdownMenuSeparator className="mx-0" />}
                            {/* 源行双向 sticky：滚过的源行钉在顶部、未滚到的钉在底部，偏移按行高累加。
                                钉住时要盖住底下滚动的分类行：满宽、直角、不透明底，高亮也用不透明的 accent。 */}
                            <DropdownMenuPrimitive.CheckboxItem
                              className={dataRow + ' sticky z-10 bg-popover font-medium data-[highlighted]:bg-accent'}
                              style={{
                                top: `${index * DATA_ROW_REM}rem`,
                                bottom: `${(visibleSources.length - 1 - index) * DATA_ROW_REM}rem`,
                              }}
                              checked={checked}
                              onSelect={(event) => event.preventDefault()}
                              onCheckedChange={(value) =>
                                replaceSource(
                                  source.id,
                                  value === true ? { sourceId: source.id } : null,
                                )
                              }
                            >
                              <span className="min-w-0 flex-1 truncate">
                                {sourceName(source)}
                              </span>
                              <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
                                {t('chat.composer.dataMenuItemCount', {
                                  count: source.totalItemCount,
                                })}
                              </span>
                              <span className={MENU_INDICATOR} aria-hidden="true">
                                {checked === true ? <IconCheck className="size-4" /> : checked === 'indeterminate' ? <IconMinus className="size-4" /> : null}
                              </span>
                            </DropdownMenuPrimitive.CheckboxItem>
                            {categories.map((category) => (
                              <DropdownMenuCheckboxItem
                                key={`${source.id}/${category.id}`}
                                className="pl-6"
                                checked={ids.has(category.id)}
                                onSelect={(event) => event.preventDefault()}
                                onCheckedChange={(value) => {
                                  const next = new Set(ids)
                                  if (value === true) next.add(category.id)
                                  else next.delete(category.id)
                                  replaceSource(
                                    source.id,
                                    !next.size
                                      ? null
                                      : next.size === categories.length
                                        ? { sourceId: source.id }
                                        : {
                                            sourceId: source.id,
                                            categoryIds: [...next],
                                          },
                                  )
                                }}
                              >
                                <span className="min-w-0 flex-1 truncate">
                                  {category.title}
                                </span>
                                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                                  {t('chat.composer.dataMenuItemCount', {
                                    count: category.itemCount,
                                  })}
                                </span>
                              </DropdownMenuCheckboxItem>
                            ))}
                          </Fragment>
                        )
                      })}
                    </div>
                  </div>
                  {shell && (
                    <div className="border-t border-muted p-1">
                      <DropdownMenuItem onSelect={() => shell.openSettings('dataSources')}>
                        <IconSettings />
                        <span>{t('chat.composer.dataMenuManage')}</span>
                      </DropdownMenuItem>
                    </div>
                  )}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            {webSearchSupported && (
              // 联网搜索是一行带开关的普通行而不是菜单项：开关从下一次模型请求起生效，运行中也能切换。
              <Tooltip>
                <TooltipTrigger asChild>
                  <div className="flex items-center justify-between gap-3 rounded-sm px-2 py-2 text-sm">
                    <span className="flex min-w-0 items-center gap-2">
                      <IconSearch
                        className={
                          'size-4 shrink-0 ' +
                          (webSearchEnabled ? 'text-foreground' : 'text-muted-foreground')
                        }
                      />
                      <span className="min-w-0 truncate">{t('chat.composer.webSearch')}</span>
                    </span>
                    <Switch
                      size="sm"
                      checked={webSearchEnabled}
                      disabled={webBusy}
                      aria-label={t('chat.composer.webSearch')}
                      onCheckedChange={(value) => {
                        void workspace.setWebSearch(session.id, value).then(notify)
                      }}
                    />
                  </div>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {webBusy
                    ? t('chat.composer.webSearchUpdating')
                    : t('chat.composer.webSearchState', {
                        state: t(webSearchEnabled ? 'chat.composer.enabled' : 'chat.composer.disabled'),
                      })}
                </TooltipContent>
              </Tooltip>
            )}
          </>,
          'w-44',
        )}
        {presetChoice && chosenPreset && dropdown(
          'preset',
          <Button
            variant="ghost"
            size="sm"
            aria-label={t('chat.composer.agentPreset.selectCurrent', {
              preset: presetName(chosenPreset, t),
            })}
          >
            <IconUserCircle />
            <span className="composer-toolbar-detail">
              {presetName(chosenPreset, t)}
            </span>
          </Button>,
          <>
            <DropdownMenuLabel>
              {t('chat.composer.agentPreset.label')}
            </DropdownMenuLabel>
            <DropdownMenuRadioGroup value={chosenPreset.id}>
            {presetChoice.presets.map((row) => {
              const description = presetDescription(row, t)
              return (
                <DropdownMenuRadioItem
                  key={row.id}
                  value={row.id}
                  onSelect={() => {
                    // 选的就是默认预设时不记，宿主按建立时的默认定下
                    workspace.setAgentPreset(
                      session.id,
                      row.id === presetChoice.defaultId ? undefined : row.id,
                    )
                  }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{presetName(row, t)}</div>
                    {description && (
                      <span className="block text-xs text-muted-foreground">
                        {description}
                      </span>
                    )}
                  </div>
                </DropdownMenuRadioItem>
              )
            })}
            </DropdownMenuRadioGroup>
          </>,
          'w-max min-w-64 max-w-80',
        )}
        {dropdown(
          'permission',
          <Button
            variant="ghost"
            size="sm"
            disabled={permissionLocked}
            aria-label={t('chat.composer.selectPermissionModeCurrent', {
              mode: t('chat.composer.' + permissionKeys[permission]),
            })}
          >
            {/* 完全访问只把盾牌图标标成警示色，文字与其他项同为次级灰。 */}
            <Shield className={permission === 'full' ? 'text-warning' : undefined} />
            <span className="composer-toolbar-detail">
              {t('chat.composer.' + permissionKeys[permission])}
            </span>
          </Button>,
          <>
            <DropdownMenuLabel>
              {t('chat.composer.permissionMode')}
            </DropdownMenuLabel>
            <DropdownMenuRadioGroup value={permission}>
            {(['request', 'autoReview', 'full'] as PermissionMode[]).map(
              (mode) => {
                const Icon = permissionIcons[mode]
                return (
                  <DropdownMenuRadioItem
                    key={mode}
                    value={mode}
                    variant={mode === 'full' ? 'warning' : 'default'}
                    disabled={!!subscription && mode === 'autoReview'}
                    onSelect={() => {
                      void workspace
                        .setPermission(session.id, mode)
                        .then(success => {
                          notify(success)
                          if (success && mode === 'full' && workspace.getSession(session.id)?.permissionMode === 'full') application.interactions.acceptSessionApprovals(session.id)
                        })
                    }}
                  >
                    <Icon />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">
                        {t('chat.composer.' + permissionKeys[mode])}
                      </div>
                      <span className="text-xs text-muted-foreground">
                        {t(subscription && mode === 'autoReview'
                          ? 'chat.composer.subscriptionManualApproval'
                          : 'chat.composer.' + permissionKeys[mode] + 'Description')}
                      </span>
                    </div>
                  </DropdownMenuRadioItem>
                )
              },
            )}
            </DropdownMenuRadioGroup>
          </>,
          'w-max min-w-80',
        )}
        {goalDraft && (
          <div className="flex h-7 items-center gap-1 rounded-full bg-muted pl-2 pr-1 text-sm font-normal text-foreground">
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex items-center gap-1.5">
                  <IconTarget className="size-3.5 text-muted-foreground" />
                  <span>{t('chat.composer.goalDraftLabel')}</span>
                </span>
              </TooltipTrigger>
              <TooltipContent side="top">{t(subscription ? 'chat.composer.subscriptionGoalUnsupported' : 'chat.composer.goalDraftTooltip')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('chat.composer.goalDraftCancel')}
                  onClick={() => composer.setGoal(session.id, false)}
                >
                  <IconX />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{t('chat.composer.goalDraftCancel')}</TooltipContent>
            </Tooltip>
          </div>
        )}
        <FeatureComposerToolbar session={session} unsupported={unsupported('pluginTools')} />
        {batchAvailable && dropdown(
          'batch',
          <Button
            variant={batchEnabled ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={batchEnabled}
            aria-label={t(batchEnabled ? 'chat.composer.batchEnabled' : 'chat.composer.batchDisabled')}
          >
            <IconClock aria-hidden="true" />
            <span className="hidden sm:inline">{t('chat.composer.batch')}</span>
          </Button>,
          <>
            <DropdownMenuLabel>{t('chat.composer.batchDeadline')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={batchDeadlineValue}>
              {[30, 60, 120].map((minutes) => (
                <DropdownMenuRadioItem
                  key={minutes}
                  value={String(minutes)}
                  onSelect={() => {
                    setCustomDeadlineEditing(false)
                    workspace.updateLocal(session.id, {
                      serviceTier: 'ft_batch',
                      batchDeadlineMinutes: minutes,
                    })
                  }}
                >
                  {t('chat.composer.batchDeadlineMinutes', { minutes })}
                </DropdownMenuRadioItem>
              ))}
              <DropdownMenuRadioItem
                value="custom"
                onSelect={(event) => {
                  event.preventDefault()
                  setCustomDeadlineEditing(true)
                  updateCustomDeadline(customDeadlineDraft)
                }}
              >
                {t('chat.composer.batchDeadlineCustom')}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            {(customDeadlineEditing || batchDeadlineValue === 'custom') && <div className="space-y-2 px-2 py-1.5">
              <div className="flex items-center gap-1.5">
                <Input
                  type="number"
                  min={1}
                  max={120}
                  step={1}
                  value={customDeadlineDraft}
                  aria-label={t('chat.composer.batchDeadlinePrompt')}
                  onChange={(event) => {
                    const value = event.target.value
                    setCustomDeadlineDraft(value)
                    setCustomDeadlineEditing(true)
                    updateCustomDeadline(value)
                  }}
                  onKeyDown={(event) => {
                    event.stopPropagation()
                  }}
                  className="w-20"
                  size="sm"
                />
                <span className="text-xs text-muted-foreground">min</span>
              </div>
              {customDeadlineInvalid && (
                <div className="text-xs text-destructive">{t('chat.composer.batchDeadlineInvalid')}</div>
              )}
            </div>}
            {batchEnabled && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => workspace.updateLocal(session.id, { serviceTier: undefined })}>
                  {t('chat.composer.batchDisable')}
                </DropdownMenuItem>
              </>
            )}
          </>,
          'w-44',
        )}
      </div>
      <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
        {showContextUsage && session.ephemeralKind !== 'sideChat' && (
          <ContextProgress sessionId={session.id} hasModel={!!model} />
        )}
        {dropdown(
          'model',
          <Button
            variant="ghost"
            size="sm"
            className="min-w-0 max-w-80"
            aria-label={t('chat.composer.chooseModel')}
            // 主对话的模型按钮是不推荐模型提示的锚点（stores/react/deprecated-model-tip.ts）；侧边对话不提示。
            data-feature-tip={session.ephemeralKind === 'sideChat' ? undefined : 'composer:model'}
          >
            {modelName ? (
              <>
                {!managed && (
                  <span className="min-w-0 truncate">{providerLabel} /</span>
                )}
                <span className="min-w-0 truncate text-foreground">{modelName}</span>
              </>
            ) : (
              <span className="text-foreground">{modelLabel}</span>
            )}
            {/* 无可用/未选中模型时不展示思考强度，避免出现「暂无可用模型 中等」。 */}
            {showEffort && (
              <span className="composer-toolbar-detail shrink-0">
                {effortLabel(effort)}
              </span>
            )}
            <IconChevronDown />
          </Button>,
          view === 'effort' && model ? (
            <div key="effort" className={viewSwitched ? viewEnter : undefined}>
              {/* 切换行只包住文字，hover 底色贴着内容居中；用原语避开基础菜单项的内边距与字号。 */}
              <DropdownMenuPrimitive.Item
                ref={toggle}
                className="mx-auto my-0.5 flex w-fit max-w-full cursor-default select-none flex-col items-center rounded-md px-2 py-1 outline-none data-[highlighted]:bg-accent/80"
                aria-label={t('chat.composer.chooseModel')}
                onSelect={(event) => {
                  event.preventDefault()
                  changeView('models')
                }}
                onKeyDown={(event) => {
                  if (showEffort && event.key === 'ArrowDown') {
                    event.preventDefault()
                    slider.current?.focus()
                  }
                }}
              >
                {showEffort && <span className="text-sm font-medium text-primary">
                  {effortLabel(displayEffort)}
                </span>}
                <span className="flex min-w-0 max-w-full items-center gap-0.5 text-xs text-muted-foreground">
                  <span className="truncate">{modelLabel}</span>
                  <IconChevronRight className="size-3 shrink-0" />
                </span>
              </DropdownMenuPrimitive.Item>
              {showEffort && <div className="px-2 pb-1.5 pt-1">
                <Slider.Root
                  className="relative flex h-7 w-full touch-none select-none items-center"
                  value={[selectableEfforts.indexOf(displayEffort)]}
                  min={0}
                  max={selectableEfforts.length - 1}
                  step={1}
                  onValueChange={([value]) => setDisplayEffort(selectableEfforts[value])}
                  onValueCommit={([value]) => {
                    void workspace
                      .selectEffort(session.id, selectableEfforts[value])
                      .then(notifyAs('chat.composer.effortChangeFailed'))
                      .catch(() => failed('chat.composer.effortChangeFailed'))
                  }}
                >
                  <Slider.Track className="react-effort-track relative h-6 flex-1 overflow-hidden rounded-full bg-switch-track">
                    <Slider.Range className="absolute h-full rounded-l-full bg-primary" />
                    {selectableEfforts.map((value, index) => {
                      const percent = (index / (selectableEfforts.length - 1)) * 100
                      return (
                        <span
                          key={value}
                          className={
                            'react-effort-tick ' +
                            (index <= selectableEfforts.indexOf(displayEffort)
                              ? 'bg-primary-foreground/30'
                              : 'bg-muted-foreground/50')
                          }
                          style={{
                            left: `calc(${percent}% + ${14 - (percent / 50) * 14}px)`,
                          }}
                        />
                      )
                    })}
                  </Slider.Track>
                  <Slider.Thumb
                    ref={slider}
                    className="react-effort-thumb top-0 block size-7 rounded-full focus-ring"
                    aria-label={t('chat.composer.reasoningEffort')}
                    aria-valuetext={effortLabel(displayEffort)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        setMenu(null)
                      } else if (
                        event.key === 'ArrowUp' ||
                        event.key === 'ArrowDown'
                      ) {
                        event.preventDefault()
                        event.stopPropagation()
                        toggle.current?.focus()
                      }
                    }}
                  />
                </Slider.Root>
              </div>}
              {subscription && <subscription.Usage />}
              {/* 菜单展示后续消息的配置，当前生成继续使用已提交的模型和推理强度。 */}
              {busy && (
                <p className="mt-1 border-t border-border/60 px-2 pb-1 pt-2 text-center text-xs text-muted-foreground">
                  {t(activeSubscription ? 'chat.composer.subscriptionModelLocked' : 'chat.composer.modelChangesApplyToNextMessage')}
                </p>
              )}
            </div>
          ) : (
            <div key="models" ref={list} className={viewSwitched ? viewEnter : undefined}>
              <DropdownMenuRadioGroup
                value={selection.providerName + '\0' + selection.model}
              >
                {models.providers.map((group) => (
                  <div key={group.name}>
                    <div className="flex items-center gap-2 pr-1">
                      {/* 上下等距，文字与 24px 的刷新按钮同在 24px 行高里居中，两者中线对齐 */}
                      <DropdownMenuLabel className="min-w-0 flex-1 truncate">
                        {pickerLabel(group)}
                      </DropdownMenuLabel>
                      {group.name === managedExt?.providerId && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <DropdownMenuItem
                              aria-label={t(
                                refreshState === 'refreshed'
                                  ? 'chat.composer.modelsRefreshed'
                                  : 'chat.composer.refreshModels',
                              )}
                              className="size-6 justify-center rounded-md p-0 text-muted-foreground"
                              onSelect={(event) => {
                                event.preventDefault()
                                refreshModels()
                              }}
                            >
                              {refreshState === 'refreshed' ? (
                                <IconCheck />
                              ) : (
                                <IconRefresh className={refreshState === 'refreshing' ? 'animate-spin' : undefined} />
                              )}
                            </DropdownMenuItem>
                          </TooltipTrigger>
                          <TooltipContent side="top">
                            {t(
                              refreshState === 'refreshed'
                                ? 'chat.composer.modelsRefreshed'
                                : 'chat.composer.refreshModels',
                            )}
                          </TooltipContent>
                        </Tooltip>
                      )}
                    </div>
                    {group.models.map((candidate) => {
                      const icon = modelIcon(candidate)
                      return (
                        <ModelProfileCard key={candidate.id} model={candidate}>
                          <DropdownMenuRadioItem
                            value={group.name + '\0' + candidate.id}
                            textValue={candidate.name}
                            disabled={activeSubscription || (busy && group.subscription)}
                            onSelect={(event) => {
                              event.preventDefault()
                              void workspace
                                .selectModel(session.id, {
                                  providerName: group.name,
                                  model: candidate.id,
                                })
                                .then(notifyAs('chat.composer.modelChangeFailed'))
                                .catch(() => failed('chat.composer.modelChangeFailed'))
                              // 选了 Orchestrator：没有强度可调，直接收起菜单
                              if (candidate.orchestrator) setMenu(null)
                              else changeView('effort')
                            }}
                          >
                            {icon && (
                              <img
                                src={icon.url}
                                alt=""
                                aria-hidden="true"
                                className={
                                  'size-4 shrink-0 ' +
                                  (icon.radiusClass ?? 'rounded-sm') +
                                  (icon.invertInDark ? ' dark:invert' : '')
                                }
                              />
                            )}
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
              {busy && (activeSubscription || models.providers.some(group => group.subscription)) && (
                <p className="px-2 py-1 text-xs text-muted-foreground">{t('chat.composer.subscriptionModelLocked')}</p>
              )}
              {!hasModels && (
                <>
                  <div className="flex items-center gap-1.5 px-2 py-1.5 text-xs text-muted-foreground" role="status" data-models-empty>
                    {catalogPending && !deviceOffline && <Spinner />}
                    {deviceOffline && catalogPending
                      ? t('chat.composer.deviceModelsOffline', { device: deviceName })
                      : catalogPending
                        ? t('chat.composer.deviceModelsLoading', { device: deviceName })
                        : t('chat.composer.noModels')}
                  </div>
                  {!catalogPending && !deviceOffline && !remote && shell && (
                    <DropdownMenuItem
                      onSelect={() => {
                        setMenu(null)
                        shell.openSettings('models')
                      }}
                    >
                      <IconSettings aria-hidden="true" />
                      <span>{t('chat.composer.configureModel')}</span>
                    </DropdownMenuItem>
                  )}
                </>
              )}
            </div>
          ),
          // 用量入口和标识都需要行内空间。
          subscription || (view === 'models' &&
            models.providers.some((group) => group.models.some((candidate) => candidate.profile?.tags.length)))
            ? 'w-80'
            : 'w-60',
          'end',
          t('chat.composer.chooseModel'),
        )}
        <SendControls sessionId={session.id} />
      </div>
    </div>
  )
})
