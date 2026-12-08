import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { SettingsPage } from './SettingsPage'
import { SettingsGroup } from './SettingsGroup'
import { SettingsRow } from './SettingsRow'
import { Switch } from '../ui/Switch'

/** 「集成」组的「画中画」页：只有全局开关「总是隐藏画中画」，内置浏览器、Chrome 与电脑操控三路共用。 */
export function AgentViewSettings() {
  const { agentView } = useApplication(), { t } = useCoreMessages()
  const alwaysHide = useStore(agentView.store, state => state.alwaysHide)
  return <SettingsPage title={t('settings.tabs.agentView')} description={t('settings.agentView.description')}>
    <SettingsGroup>
      <SettingsRow title={t('settings.agentView.alwaysHide.title')} description={t('settings.agentView.alwaysHide.description')}
        action={<Switch checked={alwaysHide} onCheckedChange={value => { void agentView.setAlwaysHide(value) }} aria-label={t('settings.agentView.alwaysHide.title')} />} />
    </SettingsGroup>
  </SettingsPage>
}
