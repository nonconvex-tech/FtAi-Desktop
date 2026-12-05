import { useState } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  Switch,
  useFeatureActions,
  useMessages,
} from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { useRemoteControl } from './binding.ts'
import type { RemoteControlRuntime } from './runtime.ts'

/**
 * 「功能与插件」里这一行的详情页。应用在最前面放的启用开关就是「允许远程控制这台电脑」（宿主记着，命令行的
 * `ftai remote-control on | off` 改的也是它），这里只有配对方式：一项普通设置，关着时也能改，开启时用它，开着时当场生效。
 * 只能在这台电脑上改；显示的值以宿主推回的状态为准。关掉配对确认会降低安全（同账号的设备不经确认就能控制这台电脑），要先确认。
 */
export function createSettings(runtime: RemoteControlRuntime, scope: MessageScope) {
  return function RemoteControlSettings() {
    const { t } = useMessages(scope)
    const actions = useFeatureActions('remote-control')
    const { state, identity, host } = useRemoteControl(runtime)
    const pairing = host?.pairing ?? 'required'
    const [confirming, setConfirming] = useState(false)
    return (
      <SettingsPage
        title={t('title')}
        description={t('settings.description')}
        action={
          <Button
            variant="outline"
            size="lg"
            className="h-8 shrink-0 px-3"
            onClick={() => {
              if (state.pageView !== 'addServer') runtime.setPageView('main')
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
            action={<Switch
              aria-label={t('settings.pairing')}
              checked={pairing === 'required'}
              disabled={!host || state.busy}
              onCheckedChange={required => {
                if (required) void runtime.setPairing('required')
                else setConfirming(true)
              }}
            />}
          />
        </SettingsGroup>
        <Dialog open={confirming} onOpenChange={setConfirming}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('pairingOff.title')}</DialogTitle>
              <DialogDescription>{t('pairingOff.description')}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="xl" variant="outline" onClick={() => setConfirming(false)}>{t('cancel')}</Button>
              <Button
                size="xl"
                variant="destructive"
                onClick={() => {
                  setConfirming(false)
                  void runtime.setPairing('none')
                }}
              >
                {t('pairingOff.confirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        {state.error?.kind === 'setting' && <SettingsGroup variant="plain">
          <p role="alert" className="text-xs text-destructive">
            {t('errors.setting')}
            <Button variant="link" size="xs" className="ml-1 text-destructive" onClick={() => runtime.dismissError()}>{t('dismiss')}</Button>
          </p>
        </SettingsGroup>}
      </SettingsPage>
    )
  }
}
