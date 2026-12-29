import type { MessageScope } from '@ftai/plugin-sdk/features'
import { SegmentedControl, useMessages, useShellNotice } from '@ftai/plugin-sdk/app'
import type { Mode } from '../../types.ts'
import type { HostPort } from './runtime.ts'

const MODES: readonly Mode[] = ['observe', 'auto']

/** 「只观察 / 自动」的切换，点了就存：第一次使用的页面与右侧面板共用。 */
export function ModeSwitch({ mode, host, messages }: { mode: Mode; host: HostPort; messages: MessageScope }) {
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  return <SegmentedControl label={t('settings.mode')} value={mode} equalWidth options={MODES.map(value => ({ value, label: t(`settings.modes.${value}`) }))}
    onValueChange={value => { host.setMode(value).catch(() => { showNotice('error', t('settings.saveFailed')) }) }} />
}
