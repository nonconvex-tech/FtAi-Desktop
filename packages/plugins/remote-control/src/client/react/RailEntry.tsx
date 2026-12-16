import { useId } from 'react'
import {
  Button,
  StatusDot,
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
import { CONNECTION_TONE, useRemoteControl } from './binding.ts'
import type { RemoteControlRuntime } from './runtime.ts'

/**
 * 导航栏底部「设备」常驻入口（与设置齿轮对称）：
 * - 点击直接打开「设备」专属页面，不再弹出 320px 浮层卡片；
 * - 若当前已在「设备」页的子视图（如添加设备 / 添加服务器）中再次点击，回到设备主页；
 * - 右下角状态点与 tooltip 实时反映本机远程连接态、待确认配对数及远程设备数量。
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

    // 状态点叠在入口图标右下角：待确认配对优先，其次是本机连接态；完整状态同时进入按钮名称与 tooltip。
    const indicatorTone = pendingPairings > 0 ? 'warning' : live ? CONNECTION_TONE[live.connection] : 'neutral'

    const handleClick = () => {
      if (active) {
        runtime.setPageView('main')
        return
      }
      runtime.leaveAddPage()
      actions.openView()
    }

    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="relative inline-flex shrink-0">
            <Button
              variant="ghost"
              size="icon-lg"
              className="app-shell-rail-button"
              data-active={active || undefined}
              aria-current={active ? 'page' : undefined}
              aria-label={entryLabel}
              aria-describedby={entryHintId}
              onClick={handleClick}
            >
              <IconDevices />
            </Button>
            {/* 状态点垫一圈侧栏底色，避免底层图标线条穿透。外层用 flex 只包住圆点，行内元素会被行高撑成竖条盖住图标。 */}
            <span className="pointer-events-none absolute right-1 bottom-1 flex rounded-full bg-sidebar p-0.5">
              <StatusDot tone={indicatorTone} />
            </span>
            <span id={entryHintId} className="sr-only">{t('entryHint')}</span>
            <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
              {account.user ? entryStatus : t('connection.off')}
            </span>
          </span>
        </TooltipTrigger>
        {/* 位于单栏侧栏底栏右侧，与设置按钮统一向上弹出，避免向右遮挡相邻按钮与主画布 */}
        <TooltipContent side="top">{entryLabel}</TooltipContent>
      </Tooltip>
    )
  }
}
