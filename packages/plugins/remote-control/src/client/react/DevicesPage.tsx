import { useId } from 'react'
import {
  Badge,
  Button,
  FeaturePage,
  Notice,
  SegmentedControl,
  SettingsGroup,
  SettingsRow,
  StatusDot,
  SurfaceCard,
  useMessages,
  type FeaturePageProps,
} from '@ftai/plugin-sdk/app'
import { ServerSetupPanel, useAccount, useConnectedDevices, useServerSetupSession } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { AccountDevices } from './AccountDevices.tsx'
import { incomingPairings, useRemoteControl } from './binding.ts'
import { ConnectActions, ControlledDevices } from './ControlledDevices.tsx'
import { InfoHoverHint } from './device-parts.tsx'
import { IncomingPairing } from './IncomingPairing.tsx'
import { LocalAccess } from './LocalAccess.tsx'
import type { PeerSharing } from './peer-sharing.ts'
import type { ControlError, RemoteControlRuntime } from './runtime.ts'

interface ViewProps {
  runtime: RemoteControlRuntime
  scope: MessageScope
}

/**
 * 「设备」页。两个标签分开两件事：「我控制的设备」（默认）是由本机接入的电脑与 Linux 服务器，「允许访问本机」是手机或其他电脑
 * 来控制这台电脑；另有接入同账号设备、接入 Linux 服务器两个子页。停在哪个视图记在运行时里，进应用的前进、后退历史。
 */
export function createDevicesPage(runtime: RemoteControlRuntime, sharing: PeerSharing, scope: MessageScope) {
  return function RemoteControlDevicesPage() {
    const { pageView } = useRemoteControl(runtime).state
    switch (pageView) {
      case 'addServer': return <AddServerView runtime={runtime} scope={scope} />
      case 'add': return <AddAccountDeviceView runtime={runtime} scope={scope} />
      case 'main':
      case 'access': return <DeviceTabs tab={pageView} runtime={runtime} sharing={sharing} scope={scope} />
    }
  }
}

/** 各视图共用的页面外壳：来访配对排在最上面，不论停在哪个标签或子页都看得到。 */
function DevicesFrame({ runtime, scope, children, ...page }: ViewProps & FeaturePageProps) {
  return (
    <FeaturePage {...page}>
      <IncomingPairing runtime={runtime} scope={scope} />
      {children}
    </FeaturePage>
  )
}

/** 接入 Linux 服务器：向导的进度由应用保活，离开本页不中断。 */
function AddServerView({ runtime, scope }: ViewProps) {
  const { t } = useMessages(scope)
  const serverSetup = useServerSetupSession()
  const back = () => runtime.setPageView('main')
  return (
    <DevicesFrame
      runtime={runtime}
      scope={scope}
      onBack={back}
      title={t('addServer.title')}
      description={t('addServer.description')}
      actions={
        serverSetup.active ? (
          <Button
            variant="ghost"
            onClick={() => {
              serverSetup.cancel()
              back()
            }}
          >
            {t('addServer.abandon')}
          </Button>
        ) : undefined
      }
    >
      <SurfaceCard>
        {serverSetup.active && (
          <div className="flex items-center gap-2 px-5 py-2.75 text-xs text-muted-foreground">
            <StatusDot tone="success" />
            <span>{t('addServer.keepAliveHint')}</span>
          </div>
        )}
        <ServerSetupPanel onSwitchToAccountDevices={() => runtime.setPageView('add')} onDone={back} />
      </SurfaceCard>
    </DevicesFrame>
  )
}

/** 接入同账号设备：选一台，点完回到列表看它连上。 */
function AddAccountDeviceView({ runtime, scope }: ViewProps) {
  const { t } = useMessages(scope)
  const account = useAccount()
  const connected = useConnectedDevices()
  const back = () => runtime.setPageView('main')
  return (
    <DevicesFrame runtime={runtime} scope={scope} onBack={back} title={t('addPage.title')} description={t('addPage.description')}>
      {account.user && connected.supported ? (
        <AccountDevices scope={scope} onAdded={back} />
      ) : (
        <SettingsGroup>
          <SettingsRow title={t('signInFirst')} action={<Button onClick={() => account.signIn()}>{t('signIn')}</Button>} />
        </SettingsGroup>
      )}
    </DevicesFrame>
  )
}

/** 两个标签。这台电脑不能控制别的设备时（宿主上没有控制端）不分标签，只有「允许访问本机」的内容。 */
function DeviceTabs({ tab, runtime, sharing, scope }: ViewProps & { tab: 'main' | 'access'; sharing: PeerSharing }) {
  const { t, n } = useMessages(scope)
  const { state, host } = useRemoteControl(runtime)
  const connected = useConnectedDevices()
  const id = useId()
  const waiting = incomingPairings(state, host).count
  const access = <LocalAccess runtime={runtime} scope={scope} />
  return (
    <DevicesFrame
      runtime={runtime}
      scope={scope}
      title={t('center.title')}
      titleSuffix={<InfoHoverHint label={t('detail.moreInfo')}>{t('center.description')}</InfoHoverHint>}
    >
      {state.error && <ErrorNotice error={state.error} busy={state.busy} runtime={runtime} scope={scope} />}
      {connected.supported ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SegmentedControl
              role="tablist"
              label={t('center.title')}
              value={tab}
              onValueChange={(value) => runtime.setPageView(value)}
              options={[
                { value: 'main', label: t('center.tabs.controlled'), id: `${id}-main`, controls: `${id}-panel` },
                {
                  value: 'access',
                  // 停在另一个标签时也看得出有来访设备等确认；处理的地方在页面顶部
                  label: waiting === 0 ? t('center.tabs.access') : (
                    <span className="inline-flex items-center gap-1.5">
                      {t('center.tabs.access')}
                      <Badge tone="warning">
                        <span aria-hidden="true">{n(waiting)}</span>
                        <span className="sr-only">{t('pairing.deferred', { count: n(waiting) }, waiting)}</span>
                      </Badge>
                    </span>
                  ),
                  id: `${id}-access`,
                  controls: `${id}-panel`,
                },
              ]}
            />
            {tab === 'main' && <ConnectActions runtime={runtime} scope={scope} connected={connected} />}
          </div>
          <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`} className="flex flex-col gap-7">
            {tab === 'main' ? <ControlledDevices runtime={runtime} scope={scope} connected={connected} sharing={sharing} /> : access}
          </div>
        </>
      ) : access}
    </DevicesFrame>
  )
}

/** 每种错误的提示是否可收起、可重试；新增错误类型漏写这里编译不通过。 */
const ERROR_ACTIONS = {
  connection: { dismissable: false, retryable: false },
  setting: { dismissable: true, retryable: false },
  disconnect: { dismissable: true, retryable: true },
  revoke: { dismissable: false, retryable: true },
  permissionSync: { dismissable: false, retryable: true },
  permissionSave: { dismissable: false, retryable: true },
} satisfies Record<ControlError['kind'], { dismissable: boolean; retryable: boolean }>

function errorText(t: MessageScope['t'], error: ControlError) {
  if (error.kind === 'revoke' || error.kind === 'disconnect') {
    return t(`errors.${error.kind}`, { device: error.deviceName || t('pairing.unnamedDevice') })
  }
  return t(`errors.${error.kind}`)
}

function ErrorNotice({ error, busy, runtime, scope }: ViewProps & { error: ControlError; busy: boolean }) {
  const { t } = useMessages(scope)
  const { dismissable, retryable } = ERROR_ACTIONS[error.kind]
  return (
    <Notice
      tone="danger"
      title={errorText(t, error)}
      action={
        <div className="flex items-center gap-2">
          {dismissable && (
            <Button variant="ghost" size="xs" onClick={() => runtime.dismissError()}>
              {t('dismiss')}
            </Button>
          )}
          {retryable && (
            <Button variant="outline" size="xs" disabled={busy} onClick={() => runtime.retry()}>
              {t('retry')}
            </Button>
          )}
        </div>
      }
    />
  )
}
