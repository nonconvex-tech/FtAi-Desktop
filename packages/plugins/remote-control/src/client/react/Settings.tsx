import {
  Button,
  Notice,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  useFeatureActions,
  useMessages,
} from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { useRemoteControl } from './binding.ts'
import { PairingSwitch } from './ConfirmDialog.tsx'
import type { RemoteControlRuntime } from './runtime.ts'

/**
 * 「功能与插件」里这一行的详情页。应用在最前面放的启用开关就是「允许远程控制这台电脑」（宿主记着，命令行的
 * `ftai remote-control on | off` 改的也是它），这里只有配对方式：一项普通设置，关着时也能改，开启时用它，开着时当场生效。
 * 只能在这台电脑上改；显示的值以宿主推回的状态为准。关掉配对确认的二次确认见 {@link PairingSwitch}。
 */
export function createSettings(runtime: RemoteControlRuntime, scope: MessageScope) {
  return function RemoteControlSettings() {
    const { t } = useMessages(scope)
    const actions = useFeatureActions('remote-control')
    const { state, identity, host } = useRemoteControl(runtime)
    const pairing = host?.pairing ?? 'required'
    return (
      <SettingsPage
        title={t('title')}
        description={t('settings.description')}
        action={
          <Button
            variant="outline"
            onClick={() => {
              runtime.leaveAddPage()
              actions.openView()
            }}
          >
            {t('settings.openDevicesPage')}
          </Button>
        }
      >
        <SettingsGroup title={t('settings.group')} description={identity ? undefined : t('signInFirst')}>
          <SettingsRow
            title={t('settings.pairing')}
            description={t(pairing === 'required' ? 'settings.pairingRequired' : 'settings.pairingNone')}
            action={<PairingSwitch runtime={runtime} scope={scope} host={host} busy={state.busy} />}
          />
        </SettingsGroup>
        {state.error?.kind === 'setting' && <SettingsGroup variant="plain">
          <Notice
            tone="danger"
            title={t('errors.setting')}
            action={<Button variant="ghost" size="xs" onClick={() => runtime.dismissError()}>{t('dismiss')}</Button>}
          />
        </SettingsGroup>}
      </SettingsPage>
    )
  }
}
