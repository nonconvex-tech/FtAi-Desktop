import { useId } from 'react'
import {
  IconButton,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useFeatureActions,
  useMessages,
} from '@ftai/plugin-sdk/app'
import {
  useAccount,
  useConnectedDevices,
  useFeatureViewActive,
} from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { IconDevices } from '@tabler/icons-react'
import { useRemoteControl } from './binding.ts'
import type { RemoteControlRuntime } from './runtime.ts'

type ConnectionIndicatorKind = 'idle' | 'connected' | 'connecting' | 'replaced' | 'errored' | 'pending'

/**
 * 导航栏底部「设备」入口按钮右下角的圆形微徽章：
 * - 全状态统一圆形家族，并带侧栏底色 cutout 描边（`ring-sidebar`）与底色遮罩，避免底层图标线条穿透；
 * - 常规态用 8px 圆点（静默灰 / 在线绿 / 待确认琥珀），过渡与异常态用 10px 微徽章（旋转弧 / 暂停环 / 红圆感叹号），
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
      ) : kind === 'pending' ? (
        <span className="size-2 rounded-full bg-status-pending ring-[1.5px] ring-sidebar" />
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
 * 导航栏底部「设备」常驻入口（与设置齿轮对称）：
 * - 点击直接打开「设备」专属页面，不再弹出 320px 浮层卡片；
 * - 若当前已在「设备」页的子视图（如添加设备 / 添加服务器）中再次点击，回到设备主页；
 * - 右下角微徽章与 tooltip 实时反映本机远程连接态、待确认配对数及远程设备数量。
 */
export function createRailEntry(runtime: RemoteControlRuntime, scope: MessageScope) {
  return function RemoteControlRailEntry() {
    const { t, n } = useMessages(scope)
    const actions = useFeatureActions('remote-control')
    const account = useAccount()
    const connected = useConnectedDevices()
    const active = useFeatureViewActive('remote-control')
    const entryHintId = useId()
    const { state, identity, host } = useRemoteControl(runtime)

    // 登录着、还没收到第一份状态时不画入口；未登录时照常画，点进专属页给登录引导
    if (identity && !host) return null

    const live = host?.enabled ? host : null
    const pendingPairings = state.deferredPairings + (state.currentPairing ? 1 : 0)
    const entryStatus = t(live ? `connection.${live.connection}` : 'connection.off')
    const remoteCount = connected.supported ? connected.devices.length : 0

    const entryLabel = pendingPairings > 0
      ? t('entryLabelPending', { title: t('center.title'), count: n(pendingPairings) }, pendingPairings)
      : remoteCount > 0
        ? t('entryLabelWithRemote', { title: t('center.title'), status: entryStatus, count: n(remoteCount) }, remoteCount)
        : t('entryLabel', { title: t('center.title'), status: entryStatus })

    const indicatorKind: ConnectionIndicatorKind = pendingPairings > 0
      ? 'pending'
      : !live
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

    const handleClick = () => {
      if (active && state.pageView !== 'main') {
        runtime.setPageView('main')
        return
      }
      if (!active) {
        if (state.pageView === 'add') runtime.setPageView('main')
        actions.openView()
      }
    }

    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex shrink-0">
            <IconButton
              variant="ghost"
              size="xl"
              className="app-shell-rail-button"
              data-active={active || undefined}
              aria-current={active ? 'page' : undefined}
              label={entryLabel}
              aria-describedby={entryHintId}
              onClick={handleClick}
              icon={
                <>
                  <IconDevices />
                  <ConnectionBadge kind={indicatorKind} />
                </>
              }
            />
            <span id={entryHintId} className="sr-only">{t('entryHint')}</span>
            <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
              {account.user ? entryStatus : t('connection.off')}
            </span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="right">{entryLabel}</TooltipContent>
      </Tooltip>
    )
  }
}
