import { useEffect, useId, useState } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Switch,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  Popover,
  PopoverTrigger,
  PopoverContent,
  useMessages,
} from '@ftai/plugin-sdk/app'
import { useAccount, useConnectedDevices, useOpenFeatureDetail } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconDeviceLaptop,
  IconDeviceMobile,
  IconDevices,
  IconLoader2,
  IconPlus,
  IconQrcode,
  IconTrash,
} from '@tabler/icons-react'
import { ConnectedDevicesSection } from './ConnectedDevices.tsx'
import type { RemoteControlRuntime } from './runtime.ts'
import { useRemoteControl } from './binding.ts'
import { GLYPH, ROW, ROW_BUTTON, SECTION_LABEL } from './rows.ts'
import { sinceLabel } from './time.ts'

type ConnectionIndicatorKind = 'idle' | 'connected' | 'connecting' | 'replaced' | 'errored'

/**
 * 导航栏底部「设备」入口按钮右下角的圆形微徽章（docs/specs/UI-STYLE-GUIDE.md「颜色」）：
 * - 全状态统一圆形家族，并带侧栏底色 cutout 描边（`ring-sidebar`）与底色遮罩，避免底层图标线条穿透；
 * - 常规态用 8px 圆点（静默灰 / 在线绿），过渡与异常态用 10px 微徽章（旋转弧 / 暂停环 / 红圆感叹号），
 *   颜色与形状双重区分，完整状态同时进入按钮名称与 tooltip。
 */
function ConnectionBadge({ kind }: { kind: ConnectionIndicatorKind }) {
  return (
    <span
      className="pointer-events-none absolute right-1 bottom-1 flex size-2.5 items-center justify-center [&_svg]:!size-2.5"
      data-connection-indicator={kind}
      aria-hidden="true"
    >
      {kind === 'connected' ? (
        <span className="size-2 rounded-full bg-status-online ring-[1.5px] ring-sidebar" />
      ) : kind === 'connecting' ? (
        <span className="inline-flex size-2.5 items-center justify-center rounded-full bg-sidebar text-status-pending ring-[1.5px] ring-sidebar">
          <svg className="animate-spin" viewBox="0 0 12 12" fill="none">
            <circle cx="6" cy="6" r="4.2" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.8" />
            <path d="M6 1.8 A4.2 4.2 0 0 1 10.2 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        </span>
      ) : kind === 'replaced' ? (
        <span className="inline-flex size-2.5 items-center justify-center rounded-full bg-sidebar text-status-pending ring-[1.5px] ring-sidebar">
          <svg viewBox="0 0 12 12" fill="none">
            <circle cx="6" cy="6" r="4.5" stroke="currentColor" strokeWidth="1.6" />
            <rect x="4.3" y="4" width="1.2" height="4" rx="0.6" fill="currentColor" />
            <rect x="6.5" y="4" width="1.2" height="4" rx="0.6" fill="currentColor" />
          </svg>
        </span>
      ) : kind === 'errored' ? (
        <span className="inline-flex size-2.5 items-center justify-center rounded-full bg-status-error text-destructive-foreground ring-[1.5px] ring-sidebar">
          <svg viewBox="0 0 12 12" fill="none">
            <path d="M6 3.2V6.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            <circle cx="6" cy="8.9" r="0.95" fill="currentColor" />
          </svg>
        </span>
      ) : (
        <span className="size-2 rounded-full bg-status-idle ring-[1.5px] ring-sidebar" />
      )}
    </span>
  )
}

/**
 * 设备中心（导航栏底部「设备」入口的弹层，docs/features/remote-control.md「设备中心与添加 Linux 服务器」）。两段：
 * - 「这台电脑」：被手机控制。没开时整块是引导卡，按钮开启后直接进扫码页；开着时一行加开关（关闭也在这里），下面挂「用手机连接」
 *   与已配对的手机。扫码页是弹层里的子页，返回回到主视图；每次打开弹层都从主视图开始。
 * - 「我连接的设备」：这台电脑去控制别的设备（ConnectedDevices.tsx），不看上面的开关。
 */
export function createPopover(runtime: RemoteControlRuntime, scope: MessageScope) {
  return function RemoteControlPopover() {
    const messages = useMessages(scope),
      { t, d, n } = messages,
      openFeatureDetail = useOpenFeatureDetail(),
      account = useAccount()
    const entryHintId = useId()
    // 移除已配对设备要二次确认：误删后手机要回到电脑前重新输入验证码才能再连
    const [removing, setRemoving] = useState<{ deviceId: string, name: string } | null>(null)
    // 关闭要确认：连着的设备立即断开，之后都连不上这台电脑
    const [confirmingOff, setConfirmingOff] = useState(false)
    const [view, setView] = useState<'main' | 'connect'>('main')
    const { state, identity, host } = useRemoteControl(runtime)
    const connected = useConnectedDevices()
    useEffect(() => {
      if (!state.open) setView('main')
    }, [state.open])
    // 登录着、还没收到第一份状态时不画入口；没登录时照常画，引导卡给去登录的出路
    if (identity && !host) return null
    // 这一行的开关（「功能与插件」里同一份）关着：不连服务端，弹层给引导卡
    const live = host?.enabled ? host : null
    const entryStatus = t(live ? `connection.${live.connection}` : 'connection.off')
    const entryLabel = t('entryLabel', { title: t('title'), status: entryStatus })
    const indicatorKind: ConnectionIndicatorKind = !live
      ? 'idle'
      : live.connection === 'connected'
        ? 'connected'
        : live.connection === 'connecting'
          ? 'connecting'
          : live.connection === 'replaced'
            ? 'replaced'
            : live.connection === 'errored'
              ? 'errored'
              : 'idle'
    const panelStatusDot = indicatorKind === 'connected'
      ? 'bg-status-online'
      : indicatorKind === 'connecting' || indicatorKind === 'replaced'
        ? 'bg-status-pending'
        : indicatorKind === 'errored'
          ? 'bg-status-error'
          : 'bg-status-idle'
    const confirmRemove = () => {
      const target = removing
      setRemoving(null)
      if (target) void runtime.revokeDevice(target.deviceId)
    }
    const errorMessage = state.error?.kind === 'revoke'
      ? t('errors.revoke', { device: state.error.deviceName || t('pairing.unnamedDevice') })
      : state.error?.kind === 'permissionSync'
        ? t('errors.permissionSync')
        : state.error?.kind === 'permissionSave'
          ? t('errors.permissionSave')
          : state.error?.kind === 'connection'
            ? t('errors.connection')
            : state.error?.kind === 'setting'
              ? t('errors.setting')
              : null
    // 连接状态流中断会自己恢复，不给操作；设置失败没有可原样重做的操作，给「知道了」收起，再拨开关就是重试；其余给重试
    const errorBlock = errorMessage && (
      <div role="alert" className="mx-2 mb-2 text-xs text-destructive">
        <p>{errorMessage}</p>
        {state.error?.kind === 'setting' ? (
          <Button variant="link" size="3xs" className="-ml-2 text-destructive" onClick={() => runtime.dismissError()}>
            {t('dismiss')}
          </Button>
        ) : state.error?.kind !== 'connection' && (
          <Button variant="link" size="3xs" className="-ml-2 text-destructive" disabled={state.busy} onClick={() => runtime.retry()}>
            {t('retry')}
          </Button>
        )}
      </div>
    )
    // 忙碌转圈：读屏要能播报，不只是一张有名字的图
    const busyMark = (className: string) => state.busy && (
      <span role="status" className={className}>
        <IconLoader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />
        <span className="sr-only">{t('busy')}</span>
      </span>
    )
    // 最近一次出错只写到分钟，12/24 小时制随语言
    const lastError = state.connectionErrorAt !== null && t('connectionLastError', { time: d(state.connectionErrorAt, { hour: 'numeric', minute: '2-digit' }) })
    const signIn = <Button size="sm" className="w-full" onClick={() => account.signIn()}>{t('signIn')}</Button>
    const turnOn = async () => {
      // 开启后直接进扫码页：开启的目的就是用手机连上
      if (host && await runtime.turnOn(host.pairing)) setView('connect')
    }
    const close = () => runtime.setOpen(false)
    return (
      <>
      <Popover open={state.open} onOpenChange={runtime.setOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex shrink-0">
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="app-shell-rail-button relative"
                  aria-label={entryLabel}
                  aria-describedby={entryHintId}
                >
                  <IconDevices />
                  <ConnectionBadge kind={indicatorKind} />
                </Button>
              </PopoverTrigger>
              <span id={entryHintId} className="sr-only">{t('entryHint')}</span>
              <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">{entryStatus}</span>
            </span>
          </TooltipTrigger>
          <TooltipContent side="right">{entryLabel}</TooltipContent>
        </Tooltip>
        <PopoverContent
          side="right"
          align="end"
          className="max-h-[calc(100vh-1rem)] w-80 max-w-[calc(100vw-1rem)] overflow-x-hidden overflow-y-auto p-2 data-[side=right]:slide-in-from-left-2"
          aria-label={t('center.title')}
        >
          {view === 'connect' && live ? (
            <>
              <div className="flex items-center gap-1 pb-1">
                <Button variant="ghost" size="icon-xs" aria-label={t('connect.back')} onClick={() => setView('main')}>
                  <IconChevronLeft className="size-4" />
                </Button>
                <span className="flex-1 text-sm font-medium text-foreground">{t('connect.title')}</span>
                {busyMark('mr-1 inline-flex shrink-0')}
              </div>
              {errorBlock}
              <div className="flex flex-col items-center gap-2.5 px-2 pt-1 pb-1">
                <span className="flex items-center gap-1.5 text-2xs text-muted-foreground" data-panel-status>
                  <span className={`size-1.5 rounded-full ${panelStatusDot}`} aria-hidden />
                  {t(`status.${live.connection}`)}
                </span>
                {live.connection === 'errored' && lastError && <p className="text-2xs text-muted-foreground">{lastError}</p>}
                {state.qr ? (
                  <img src={state.qr} alt={t('qrAlt')} className="size-36 rounded-md bg-white" />
                ) : (
                  <div className="flex size-36 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border px-4 text-center text-xs text-muted-foreground">
                    <span>{t(
                      !identity
                        ? 'signInFirst'
                        : live.connection === 'replaced'
                          ? 'qrReplaced'
                          : live.connection === 'errored'
                            ? 'qrErrored'
                            : live.connection !== 'connected'
                            ? 'qrWaiting'
                            : state.pairing === 'failed'
                              ? 'qrFailed'
                              : 'qrLoading',
                    )}</span>
                    {state.pairing === 'failed' && live.connection === 'connected' && (
                      <Button variant="outline" size="3xs" onClick={runtime.retryQr}>{t('retry')}</Button>
                    )}
                  </div>
                )}
                <p className="text-center text-xs text-foreground">{t('qrHint')}</p>
                {live.pairing === 'required' ? (
                  <ol className="w-full list-decimal space-y-1 pl-4 text-left text-2xs text-muted-foreground marker:text-muted-foreground">
                    <li>{t('onboarding.scan')}</li>
                    <li>{t('onboarding.enter')}</li>
                    <li>{t('onboarding.allow')}</li>
                  </ol>
                ) : (
                  <p className="w-full text-2xs text-muted-foreground">{t('onboarding.direct')}</p>
                )}
                {/* 配对方式在「功能与插件」里这一行的设置页里改 */}
                <div className="flex w-full items-center gap-2 rounded-md bg-muted/60 px-2.5 py-2 text-2xs text-muted-foreground">
                  <span className="min-w-0 flex-1">{t(live.pairing === 'required' ? 'connect.pairingRequired' : 'connect.pairingNone')}</span>
                  <Button
                    variant="link"
                    size="3xs"
                    className="h-auto shrink-0 px-0 text-2xs"
                    onClick={() => {
                      close()
                      openFeatureDetail('remote-control')
                    }}
                  >
                    {t('connect.change')}
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-center gap-1 pt-0.5 pb-1 pl-2">
                <span className="flex-1 text-sm font-medium text-foreground">{t('center.title')}</span>
                {busyMark('inline-flex shrink-0')}
                {identity && connected.supported && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t('connected.add')}
                        onClick={() => {
                          close()
                          connected.add()
                        }}
                      >
                        <IconPlus className="size-4" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="right">{t('connected.add')}</TooltipContent>
                  </Tooltip>
                )}
              </div>
              {errorBlock}
              <div className={SECTION_LABEL}>{t('thisComputer')}</div>
              {live ? (
                <>
                  <div className={ROW}>
                    <span className={GLYPH}><IconDeviceLaptop className="size-4" /></span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs text-foreground" data-panel-status>{t(`status.${live.connection}`)}</span>
                      {live.connection === 'errored' && lastError && <span className="block text-2xs text-muted-foreground">{lastError}</span>}
                    </span>
                    <Switch
                      aria-label={t('toggle')}
                      checked
                      disabled={state.busy}
                      onCheckedChange={(checked) => { if (!checked) setConfirmingOff(true) }}
                    />
                  </div>
                  {state.deferredPairings > 0 && (
                    // 关掉确认框、放到稍后处理的配对请求：过期前从这里找回
                    <div className="pl-10.5">
                      <button
                        type="button"
                        className={ROW_BUTTON}
                        onClick={() => {
                          close()
                          runtime.resumePairing()
                        }}
                      >
                        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-status-pending" />
                        <span className="flex-1 text-xs text-foreground">{t('pairing.deferred', { count: n(state.deferredPairings) }, state.deferredPairings)}</span>
                        <IconChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      </button>
                    </div>
                  )}
                  <div className="pl-10.5">
                    <button type="button" className={ROW_BUTTON} onClick={() => setView('connect')}>
                      <IconQrcode className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="flex-1 text-xs text-foreground">{t('connect.entry')}</span>
                      <IconChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    </button>
                    {live.trustedDevices.length > 0 && (
                      <ul aria-label={t('devices.title')}>
                        {live.trustedDevices.map(device => {
                          const name = device.deviceName || t('pairing.unnamedDevice')
                          const lastSeen = sinceLabel(messages, device.lastSeenAt)
                          return (
                            <li key={device.deviceId} className={`${ROW} group/phone`}>
                              <IconDeviceMobile className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-xs text-foreground" title={name}>{name}</span>
                                <span className="block text-2xs tabular-nums text-muted-foreground" title={lastSeen.full}>{t('devices.lastSeen', { time: lastSeen.text })}</span>
                              </span>
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Button
                                    variant="ghost"
                                    size="icon-2xs"
                                    className="shrink-0 text-muted-foreground/60 hover:bg-destructive/10 hover:text-destructive focus-visible:text-destructive group-hover/phone:text-muted-foreground"
                                    disabled={state.busy}
                                    aria-label={t('devices.remove', { device: name })}
                                    onClick={() => setRemoving({ deviceId: device.deviceId, name })}
                                  >
                                    <IconTrash className="size-3.5" />
                                  </Button>
                                </TooltipTrigger>
                                <TooltipContent side="right" className="max-w-56">{t(state.busy ? 'busy' : 'devices.removeHint')}</TooltipContent>
                              </Tooltip>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                </>
              ) : (
                // 没开：整块是引导卡，开关收起；开启后直接进扫码页
                <div className="mx-1 flex flex-col gap-2.5 rounded-lg bg-primary/8 p-3">
                  <div className="flex items-center gap-2.5">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/12 text-primary">
                      <IconDeviceMobile className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-medium text-foreground">{t('promo.title')}</span>
                      <span className="block text-2xs text-muted-foreground" data-panel-status>{t(identity ? 'promo.off' : 'signInFirst')}</span>
                    </span>
                  </div>
                  <ul className="flex flex-col gap-1 text-xs text-foreground">
                    {(['promo.pointAway', 'promo.pointLocal'] as const).map(key => (
                      <li key={key} className="flex gap-1.5">
                        <IconCheck className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden />
                        {t(key)}
                      </li>
                    ))}
                  </ul>
                  {/* 没登录时这里就是出路：去登录，不放一个点不了的按钮 */}
                  {identity ? (
                    <Button size="sm" className="w-full" disabled={state.busy} onClick={() => void turnOn()}>
                      {state.busy && <IconLoader2 className="size-4 animate-spin" aria-hidden />}
                      {t('promo.action')}
                    </Button>
                  ) : signIn}
                </div>
              )}
              {/* 控制别的设备不看这一行的开关：开关关着时这一段照常（docs/features/remote-control.md「开关与配对规则」） */}
              {connected.supported && <ConnectedDevicesSection devices={connected} scope={scope} close={close} />}
            </>
          )}
        </PopoverContent>
      </Popover>
      {/* 放在弹层外：确认框打开时弹层可能因失焦关闭，挂在弹层里会被一起卸载 */}
      <Dialog open={removing !== null} onOpenChange={open => { if (!open) setRemoving(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('devices.confirmTitle', { device: removing?.name ?? '' })}</DialogTitle>
            <DialogDescription>{t('devices.confirmDescription')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRemoving(null)}>{t('devices.cancel')}</Button>
            <Button variant="destructive" onClick={confirmRemove}>{t('devices.confirm')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={confirmingOff} onOpenChange={setConfirmingOff}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('turnOff.title')}</DialogTitle>
            <DialogDescription>{t('turnOff.description')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmingOff(false)}>{t('cancel')}</Button>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirmingOff(false)
                void runtime.turnOff()
              }}
            >
              {t('turnOff.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      </>
    )
  }
}
