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
  IconDatabase,
  IconLoader2,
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
import { modelLabel as formatModelLabel, resolveModelSelection } from '@/lib/model-selection'
import { isManagedProvider } from '@/lib/managed-providers'
import { useManagedModelExtension } from '@/lib/managed-provider-registry'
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
import { Switch } from '../ui/Switch'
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
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '../ui/DropdownMenu'

// 用 size="sm" 再覆盖高度与内边距：图标沿用该档的 16px，文字取工具条字号。
const control =
  'h-7 gap-1.5 rounded-full px-2 py-0 text-composer font-normal text-muted-foreground/70 hover:bg-muted/60 hover:text-muted-foreground/70'
// 数据菜单直接用原语画三态方框：基础勾选项只画勾不画框，十几行分类里看不出哪些没勾。
const dataRow =
  'group relative flex h-7 cursor-default select-none items-center gap-2 rounded-sm px-2 text-xs outline-none data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50'
const dataBox =
  'flex size-3.5 shrink-0 items-center justify-center rounded border border-muted-foreground/40 text-primary-foreground group-data-[state=checked]:border-primary group-data-[state=checked]:bg-primary group-data-[state=indeterminate]:border-primary group-data-[state=indeterminate]:bg-primary'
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
export type ComposerMenu = 'add' | 'model' | 'preset' | 'permission' | 'data' | null
export type ComposerToolbarSession = Pick<Session, 'id' | 'pending' | 'ephemeralKind' | 'selectedProviderName' | 'selectedModel' | 'reasoningEffort' | 'permissionMode' | 'dataSourceSelections' | 'webSearchEnabled' | 'device' | 'agentPreset'> & Pick<SessionDraft, 'draftGoal'>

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
  const models = useStore(workspace.store, (state) => modelsOn(state, session.device).models),
    fallback = useStore(workspace.store, (state) => modelsOn(state, session.device).selection),
    defaultEffort = useStore(workspace.store, (state) => state.defaultEffort)
  const webBusy = useStore(workspace.store, (state) =>
    state.updatingSettings.has(session.id + ':webSearchEnabled'),
  )
  const catalog = useStore(composer.store, (state) => state),
    internal = useStore(identity, (state) => state.account?.internal === true),
    // 联网搜索以 FtAi 账号发出：登录了就能用，与会话选的模型无关（宿主插件 web-search 同样按登录态开放工具）。
    // 联网搜索依赖登录态（与后端 web-search 的 signed_in 判据一致）；未登录时静默隐藏。
    webSearchSupported = useStore(identity, (state) => Boolean(state.account?.user))
  const busy = useStore(
    chat.store,
    (state) => !!state.sessions.get(session.id)?.running,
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
  const effort = session.reasoningEffort ?? defaultEffort,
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
  const permission = session.permissionMode ?? 'autoReview',
    Shield = permissionIcons[permission]
  const visibleSources = catalog.sources.filter(
    (source) =>
      (internal || source.visibility !== 'internal') &&
      sourceSelection(source, catalog.enablement),
  )
  const sourceName = (source: (typeof catalog.sources)[number]) =>
    (
      source.locales[foundation.messages.locale()] ??
      source.locales['zh-CN'] ??
      source.locales['en-US'] ??
      Object.values(source.locales)[0]
    )?.name ?? source.id
  const effective = effectiveDataSelections(
    visibleSources,
    catalog.enablement,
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
            // 每次打开都从强度视图开始（Orchestrator 没有强度、目录里一个模型都没有时要说明原因，都从模型列表开始），且不带视图切换动画。
            if (name === 'model') {
              setView(orchestrator || !models.providers.some((group) => group.models.length) ? 'models' : 'effort')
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
  const managedExt = useManagedModelExtension(),
    managed = isManagedProvider(selection.providerName),
    providerLabel = provider?.displayName ?? selection.providerName,
    // 选中的模型不在目录里时回退显示模型 id；完全没有选择时区分「请选择」与「暂无可用」。
    modelName = model?.name ?? selection.model,
    modelLabel = modelName
      ? formatModelLabel(models.providers, selection)
      : t(models.providers.length ? 'chat.composer.selectModel' : 'chat.composer.noModels'),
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
      className="size-7 rounded-full text-foreground hover:bg-muted/60 hover:text-foreground"
      aria-label={t('chat.composer.addContent')}
    >
      <IconPlus className="size-4" />
    </Button>
  )
  return (
    <div className="composer-toolbar flex min-h-8 items-center justify-between gap-2 px-2 pb-2 pt-0.5">
      <div className="flex items-center gap-0.5">
        {remote ? <RemoteUnsupported reason={unsupported('attachments')!}>{addButton}</RemoteUnsupported> : dropdown(
          'add',
          addButton,
          <>
            <DropdownMenuItem
              className="gap-2"
              onSelect={() => {
                setMenu(null)
                attach()
              }}
            >
              <IconPaperclip className="size-4" />
              <span>{t('chat.composer.attachFile')}</span>
            </DropdownMenuItem>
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
                      className="scale-75"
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
            className={control}
            aria-label={t('chat.composer.agentPreset.selectCurrent', {
              preset: presetName(chosenPreset, t),
            })}
          >
            <IconUserCircle className="size-3.5" />
            <span className="composer-toolbar-detail">
              {presetName(chosenPreset, t)}
            </span>
          </Button>,
          <>
            <DropdownMenuLabel className="text-xs text-muted-foreground">
              {t('chat.composer.agentPreset.label')}
            </DropdownMenuLabel>
            {presetChoice.presets.map((row) => {
              const description = presetDescription(row, t)
              return (
                <DropdownMenuItem
                  key={row.id}
                  className="items-center gap-2 py-1.5"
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
                  {row.id === chosenPreset.id && (
                    <IconCheck className="size-4 shrink-0 text-foreground" />
                  )}
                </DropdownMenuItem>
              )
            })}
          </>,
          'w-max min-w-64 max-w-80',
        )}
        {dropdown(
          'permission',
          <Button
            variant="ghost"
            size="sm"
            className={
              control +
              (permission === 'full'
                ? ' text-destructive hover:text-destructive'
                : '')
            }
            disabled={permissionLocked}
            aria-label={t('chat.composer.selectPermissionModeCurrent', {
              mode: t('chat.composer.' + permissionKeys[permission]),
            })}
          >
            <Shield className="size-3.5" />
            <span className="composer-toolbar-detail">
              {t('chat.composer.' + permissionKeys[permission])}
            </span>
          </Button>,
          <>
            <DropdownMenuLabel className="text-xs text-muted-foreground">
              {t('chat.composer.permissionMode')}
            </DropdownMenuLabel>
            {(['request', 'autoReview', 'full'] as PermissionMode[]).map(
              (mode) => {
                const Icon = permissionIcons[mode]
                return (
                  <DropdownMenuItem
                    key={mode}
                    className="items-center gap-2 py-1.5"
                    onSelect={() => {
                      void workspace
                        .setPermission(session.id, mode)
                        .then(success => {
                          notify(success)
                          if (success && mode === 'full' && workspace.getSession(session.id)?.permissionMode === 'full') application.interactions.acceptSessionApprovals(session.id)
                        })
                    }}
                  >
                    <Icon
                      className={
                        'size-4 shrink-0' +
                        (mode === 'full' ? ' text-destructive' : '')
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <div
                        className={
                          'font-medium' +
                          (mode === 'full' ? ' text-destructive' : '')
                        }
                      >
                        {t('chat.composer.' + permissionKeys[mode])}
                      </div>
                      {/* 说明不换行，菜单宽度由最长一条撑开（w-max）。 */}
                      <span className="whitespace-nowrap text-xs text-muted-foreground">
                        {t(
                          'chat.composer.' +
                            permissionKeys[mode] +
                            'Description',
                        )}
                      </span>
                    </div>
                    {mode === permission && (
                      <IconCheck
                        className={
                          'size-4 shrink-0 ' +
                          (mode === 'full' ? 'text-destructive' : 'text-foreground')
                        }
                      />
                    )}
                  </DropdownMenuItem>
                )
              },
            )}
          </>,
          'w-max min-w-80',
        )}
        {!!visibleSources.length && remote && (
          <RemoteUnsupported reason={unsupported('dataSources')!}>
            <Button variant="ghost" size="sm" className={control} aria-label={t('chat.composer.dataMenu')}>
              <IconDatabase className="size-3.5" />
              <span className="composer-toolbar-detail">{t('chat.composer.dataMenu')}</span>
            </Button>
          </RemoteUnsupported>
        )}
        {!!visibleSources.length && !remote &&
          dropdown(
            'data',
            <Button
              variant="ghost"
              size="sm"
              className={
                control +
                (effective.length
                  ? ' text-foreground hover:text-foreground'
                  : '')
              }
              aria-label={t(
                effective.length
                  ? 'chat.composer.dataMenuWithCount'
                  : 'chat.composer.dataMenu',
                { count: effective.length },
              )}
            >
              <IconDatabase className="size-3.5" />
              <span className="composer-toolbar-detail">
                {t('chat.composer.dataMenu')}
              </span>
              {effective.length > 0 && (
                <span
                  className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary/15 px-1 text-3xs font-medium tabular-nums text-primary"
                  aria-hidden="true"
                >
                  {effective.length}
                </span>
              )}
            </Button>,
            <>
              {/* 上下 4px 留白放在滚动容器外层：sticky 的 top/bottom 以滚动容器内容盒为准，
                  留白若给滚动容器，正在滚动的行会从两摞外侧漏出来；页脚固定在滚动区之外。 */}
              <div className="flex min-h-0 flex-1 flex-col py-1">
                {/* 不画滚动条：8px thumb 会压住行尾的条目数，底摞的源行本身已经提示下面还有内容 */}
                <div className="scrollbar-none min-h-0 flex-1 overflow-y-auto overscroll-contain">
                  {visibleSources.map((source, index) => {
                    const allowed = sourceSelection(source, catalog.enablement)!,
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
                        {/* 源行双向 sticky：滚过的源行钉在顶部、未滚到的钉在底部，偏移按行高 1.75rem 累加。
                            钉住时要盖住底下滚动的分类行：满宽、直角、不透明底，高亮也用不透明的 accent。 */}
                        <DropdownMenuPrimitive.CheckboxItem
                          className={dataRow + ' sticky z-10 rounded-none bg-popover px-2.5 font-medium data-[highlighted]:bg-accent'}
                          style={{
                            top: `${index * 1.75}rem`,
                            bottom: `${(visibleSources.length - 1 - index) * 1.75}rem`,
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
                          <span className={dataBox} aria-hidden="true">
                            {checked === true ? (
                              <IconCheck className="size-3" />
                            ) : checked === 'indeterminate' ? (
                              <IconMinus className="size-3" />
                            ) : null}
                          </span>
                          <span className="min-w-0 flex-1 truncate">
                            {sourceName(source)}
                          </span>
                          <span className="shrink-0 text-2xs font-normal tabular-nums text-muted-foreground">
                            {t('chat.composer.dataMenuItemCount', {
                              count: source.totalItemCount,
                            })}
                          </span>
                        </DropdownMenuPrimitive.CheckboxItem>
                        {categories.map((category) => (
                          <DropdownMenuPrimitive.CheckboxItem
                            key={`${source.id}/${category.id}`}
                            className={dataRow + ' mx-1 pl-7 text-muted-foreground data-[highlighted]:bg-accent/80 data-[state=checked]:text-foreground'}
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
                            <span className={dataBox} aria-hidden="true">
                              {ids.has(category.id) && <IconCheck className="size-3" />}
                            </span>
                            <span className="min-w-0 flex-1 truncate">
                              {category.title}
                            </span>
                            <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                              {t('chat.composer.dataMenuItemCount', {
                                count: category.itemCount,
                              })}
                            </span>
                          </DropdownMenuPrimitive.CheckboxItem>
                        ))}
                      </Fragment>
                    )
                  })}
                </div>
              </div>
              {shell && (
                <div className="border-t border-muted p-1">
                  <DropdownMenuItem
                    className="gap-2 text-xs text-muted-foreground"
                    onSelect={() => shell.openSettings('dataSources')}
                  >
                    <IconSettings className="size-3.5" />
                    <span>{t('chat.composer.dataMenuManage')}</span>
                  </DropdownMenuItem>
                </div>
              )}
            </>,
            'flex w-80 max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] flex-col overflow-hidden p-0',
            'start',
            t('chat.composer.dataMenu'),
          )}
        {goalDraft && (
          <div className="flex h-7 items-center gap-1 rounded-full bg-muted pl-2 pr-1 text-composer font-normal text-foreground">
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex items-center gap-1.5">
                  <IconTarget className="size-3.5 text-muted-foreground" />
                  <span>{t('chat.composer.goalDraftLabel')}</span>
                </span>
              </TooltipTrigger>
              <TooltipContent side="top">{t('chat.composer.goalDraftTooltip')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-2xs"
                  className="size-5 text-muted-foreground hover:bg-background/80 hover:text-foreground"
                  aria-label={t('chat.composer.goalDraftCancel')}
                  onClick={() => composer.setGoal(session.id, false)}
                >
                  <IconX className="size-3" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{t('chat.composer.goalDraftCancel')}</TooltipContent>
            </Tooltip>
          </div>
        )}
        <FeatureComposerToolbar session={session} unsupported={unsupported('pluginTools')} />
      </div>
      <div className="flex min-w-0 items-center gap-1.5 pr-0.25">
        {catalog.showContextUsage && session.ephemeralKind !== 'sideChat' && (
          <ContextProgress sessionId={session.id} hasModel={!!model} />
        )}
        {dropdown(
          'model',
          <Button
            variant="ghost"
            size="sm"
            className={control + ' min-w-0 max-w-[20rem]'}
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
            {modelName && !orchestrator && (
              <span className="composer-toolbar-detail shrink-0">
                {effortLabel(effort)}
              </span>
            )}
            <IconChevronDown className="size-3" />
          </Button>,
          view === 'effort' ? (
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
                  if (event.key === 'ArrowDown') {
                    event.preventDefault()
                    slider.current?.focus()
                  }
                }}
              >
                <span className="text-sm font-medium text-primary">
                  {effortLabel(displayEffort)}
                </span>
                <span className="flex min-w-0 max-w-full items-center gap-0.5 text-xs text-muted-foreground">
                  <span className="truncate">{modelLabel}</span>
                  <IconChevronRight className="size-3 shrink-0" />
                </span>
              </DropdownMenuPrimitive.Item>
              <div className="px-2 pb-1.5 pt-1">
                <Slider.Root
                  className="relative flex h-7 w-full touch-none select-none items-center"
                  value={[efforts.indexOf(displayEffort)]}
                  min={0}
                  max={3}
                  step={1}
                  onValueChange={([value]) => setDisplayEffort(efforts[value])}
                  onValueCommit={([value]) => {
                    void workspace
                      .selectEffort(session.id, efforts[value])
                      .then(notifyAs('chat.composer.effortChangeFailed'))
                      .catch(() => failed('chat.composer.effortChangeFailed'))
                  }}
                >
                  <Slider.Track className="react-effort-track relative h-6 flex-1 overflow-hidden rounded-full bg-switch-track">
                    <Slider.Range className="absolute h-full rounded-l-full bg-primary" />
                    {efforts.map((value, index) => {
                      const percent = (index / 3) * 100
                      return (
                        <span
                          key={value}
                          className={
                            'react-effort-tick ' +
                            (index <= efforts.indexOf(displayEffort)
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
                    className="react-effort-thumb top-0 block size-7 rounded-full soft-ring focus-visible:soft-ring-active"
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
              </div>
              {/* 菜单展示后续消息的配置，当前生成继续使用已提交的模型和推理强度。 */}
              {busy && (
                <p className="mt-1 border-t border-border/60 px-2 pb-1 pt-2 text-center text-xs text-muted-foreground">
                  {t('chat.composer.modelChangesApplyToNextMessage')}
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
                      <DropdownMenuLabel className="min-w-0 flex-1 truncate py-1 text-xs font-normal text-muted-foreground">
                        {group.displayName ?? group.name}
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
                                <IconCheck className="!size-3.5" />
                              ) : (
                                <IconRefresh
                                  className={
                                    '!size-3.5' +
                                    (refreshState === 'refreshing'
                                      ? ' animate-spin'
                                      : '')
                                  }
                                />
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
                            indicator="check"
                            indicatorPosition="right"
                            className="gap-2"
                            textValue={candidate.name}
                            onSelect={(event) => {
                              event.preventDefault()
                              void workspace
                                .selectModel(session.id, {
                                  providerName: group.name,
                                  model: candidate.id,
                                })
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
              {!models.providers.some((group) => group.models.length) && (
                <>
                  <div className="flex items-center gap-1.5 px-2 py-1.5 text-xs text-muted-foreground" role="status" data-models-empty>
                    {catalogPending && !deviceOffline && <IconLoader2 className="size-3 shrink-0 animate-spin" aria-hidden />}
                    {deviceOffline && catalogPending
                      ? t('chat.composer.deviceModelsOffline', { device: deviceName })
                      : catalogPending
                        ? t('chat.composer.deviceModelsLoading', { device: deviceName })
                        : t('chat.composer.noModels')}
                  </div>
                  {!catalogPending && !deviceOffline && !remote && shell && (
                    <DropdownMenuItem
                      className="gap-2"
                      onSelect={() => {
                        setMenu(null)
                        shell.openSettings('models')
                      }}
                    >
                      <IconSettings className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      <span>{t('chat.composer.configureModel')}</span>
                    </DropdownMenuItem>
                  )}
                </>
              )}
            </div>
          ),
          // 标识要占行内宽度，有标识时放宽模型视图；没有时和原来一样
          view === 'models' &&
            models.providers.some((group) => group.models.some((candidate) => candidate.profile?.tags.length))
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
