import { PluginManagement } from './PluginManagement'
import { IconApps } from '@tabler/icons-react'
import { IconAdjustmentsHorizontal, IconAppWindow, IconHandClick, IconPictureInPicture, IconWorld } from '@tabler/icons-react'
import { AgentViewSettings } from './AgentViewSettings'
import type { ReactApplication } from '@/stores/react/application'
import { BrowserSettings } from './BrowserSettings'
import type { ReactNode } from 'react'
import type { FeatureIcon } from '@ftai/plugin-sdk/features'
import type { MessageScope } from '@/i18n/react'
import type { FeatureHost } from '@/stores/react/feature-host'
import { useShell } from '@/composables/react/useShell'
import { featureKey } from '@/lib/feature-ids'
import { settingsDetailOf } from '@/lib/shell-place'
import { FeatureSlot } from '../FeatureSlot'
import { GeneralSettings } from './GeneralSettings'
import { KeybindingsSettings } from './KeybindingsSettings'
import { AccountSettings } from './AccountSettings'
import { IconKeyboard, IconUser } from '@tabler/icons-react'
import { IconCpu } from '@tabler/icons-react'
import { ModelsSettings } from './ModelsSettings'
import { NetworkSettings } from './NetworkSettings'
import { DataSourcesSettings } from './DataSourcesSettings'
import { IconDatabase } from '@tabler/icons-react'
import { IconArrowFork, IconArchive, IconFileImport } from '@tabler/icons-react'
import { WorktreeSettings } from './WorktreeSettings'
import { ArchivedSettings } from './ArchivedSettings'
import { ImportSettings } from './ImportSettings'
import { StorageSettings } from './StorageSettings'
import { IconChartDonut } from '@tabler/icons-react'
import { SettingsParentBack } from './SettingsPage'
import { coreSettingsAvailable, COMPUTER_USE_FEATURE_ID, COMPUTER_USE_PLUGIN_NAME, COMPUTER_USE_SETTINGS_ID, computerUseListed } from '@/stores/react/settings-pages'
import { BROWSER_EXTENSION_PACKAGE } from '@/stores/react/browser-settings'
import { useFeatureAvailability } from '@/composables/react/useFeatureAvailability'
import { useStore } from 'zustand'
import { FeatureDetail, useFeatureRow, useFeaturePlugin } from './FeatureDetail'
import { ChromeExtensionDetail, ChromeExtensionGroupView, ChromeSettingsProvider, useChromeSettings } from './BrowserExtensionSettings'
import { PersonalizationSettings } from './PersonalizationSettings'
import { IconSparkles } from '@tabler/icons-react'

type SettingsGroup = 'personal' | 'integrations' | 'local'
export interface SettingsDetailPage { id: string; label: string; content: ReactNode; parent?: string }
export interface SettingsPageEntry extends SettingsDetailPage { group: SettingsGroup; order: number; icon: FeatureIcon; internal?: boolean }
const groups: readonly SettingsGroup[] = ['personal', 'integrations', 'local']
const featureSettings = (host: FeatureHost) => host.registry.store.getState().registrations.filter(registration => host.canOpenSettings(registration))

/** 侧栏与内容使用同一份页面表；后续迁移的核心页在这里登记，不另加模板分支。 */
export function settingsPages(host: FeatureHost, messages: MessageScope, app?: ReactApplication) {
  const pages: SettingsPageEntry[] = [{ id: 'general', group: 'personal', order: 20, label: messages.t('settings.tabs.general'), icon: IconAdjustmentsHorizontal, content: <GeneralSettings /> }]
  pages.push({ id: 'keybindings', group: 'personal', order: 30, label: messages.t('settings.tabs.keybindings'), icon: IconKeyboard, content: <KeybindingsSettings /> })
  pages.push({ id: 'archivedProjects', group: 'local', order: 20, label: messages.t('settings.tabs.archivedConversations'), icon: IconArchive, content: <ArchivedSettings/> })
  if (app?.worktreeSettings) pages.push({ id: 'worktrees', group: 'local', order: 10, label: messages.t('settings.tabs.worktrees'), icon: IconArrowFork, content: <WorktreeSettings/> })
  if (app?.storageSettings) pages.push({ id: 'storage', group: 'local', order: 40, label: messages.t('settings.tabs.storage'), icon: IconChartDonut, content: <StorageSettings/> })
  if (app?.importSettings && coreSettingsAvailable(app, 'import')) pages.push({ id: 'import', group: 'local', order: 30, label: messages.t('settings.tabs.import'), icon: IconFileImport, content: <ImportSettings/> })
  if (app?.modelsSettings) pages.push({ id: 'models', group: 'integrations', order: 10, label: messages.t('settings.tabs.models'), icon: IconCpu, content: <ModelsSettings/> })
  if (app?.dataSourcesSettings) pages.push({ id: 'dataSources', group: 'integrations', order: 12, label: messages.t('settings.tabs.dataSources'), icon: IconDatabase, content: <DataSourcesSettings/> })
  if (app?.networkSettings) pages.push({ id: 'network', group: 'personal', order: 40, label: messages.t('settings.tabs.network'), icon: IconWorld, content: <NetworkSettings/> })
  if (app?.personalization) pages.push({ id: 'personalization', group: 'personal', order: 25, label: messages.t('settings.tabs.personalization'), icon: IconSparkles, content: <PersonalizationSettings /> })
  if (app?.personalSettings) pages.push({ id: 'account', group: 'personal', order: 10, label: messages.t('settings.tabs.account'), icon: IconUser, content: <AccountSettings /> })
  if (app?.pluginManagement) pages.push({ id: 'features', group: 'integrations', order: 14, label: messages.t('settings.tabs.features'), icon: IconApps, content: <PluginManagement /> })
  if (app?.browserSettings) pages.push({ id: 'browserData', group: 'integrations', order: 60, label: messages.t('settings.tabs.browserData'), icon: IconAppWindow, content: <BrowserSettings /> })
  // 电脑操控是唯一占侧栏的一方功能设置页：入口按插件管理列表判断，不看插件注册，
  // 所以插件停用（设置页撤销）后这一条仍在，点进去只剩启用开关，能重新打开。
  if (app?.pluginManagement && computerUseListed(app)) pages.push({
    id: COMPUTER_USE_SETTINGS_ID, group: 'integrations', order: 61,
    label: messages.t('settings.tabs.computerUse'), icon: IconHandClick,
    content: <ComputerUseSettings />,
  })
  // 画中画是核心页：三路（内置浏览器、Chrome、电脑操控）共用一个全局开关，排在电脑操控之后。
  if (app?.agentView) pages.push({ id: 'agentView', group: 'integrations', order: 62, label: messages.t('settings.tabs.agentView'), icon: IconPictureInPicture, content: <AgentViewSettings /> })
  // 不能关的功能在「功能与插件」页没有行，设置页没有父页可挂，留在「通用」；声明的分组不再生效。
  for (const { feature } of featureSettings(host)) if (feature.alwaysOn) pages.push({
    id: featureKey(feature.id), group: 'personal', order: feature.settings!.order,
    label: feature.settings!.label(), icon: feature.settings!.icon, internal: feature.settings!.internal === true,
    content: <FeatureSlot host={host} kind="settings" featureId={feature.id} />,
  })
  return groups.flatMap(id => {
    const items = pages.filter(page => page.group === id).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    return items.length ? [{ id, label: messages.t(`settings.sidebar.groups.${id}`), items }] : []
  })
}

/** 其余插件的设置页不占侧栏：入口在「功能与插件」页的行上（一方功能与已安装的插件都是这一行的详情），位置仍是 feature:<id>，输入框等入口可以直达。 */
export function settingsDetailPages(host: FeatureHost): SettingsDetailPage[] {
  // 电脑操控已占侧栏（见上面那条一级页），不再作为「功能与插件」的二级页，否则会同时存在两个同 id 的页。
  return featureSettings(host).filter(({ feature }) => !feature.alwaysOn && feature.id !== COMPUTER_USE_FEATURE_ID).map(({ feature }) => ({
    id: featureKey(feature.id), label: feature.settings!.label(), parent: 'features', content: <FeatureSettingsDetail host={host} featureId={feature.id} />,
  }))
}

/**
 * 电脑操控的侧栏页：与「功能与插件」里那一行的详情是同一个组件，只是挂在侧栏、不显示返回。
 * 页面最下面是 Chrome 扩展分组（有这一页时 Chrome 只放这里，浏览器页不再有）：读取器在这一页建，经上下文交给分组——
 * 插件开着时分组由插件经内部 SDK 画，关着时由开关卡下面补画；「管理」进的 Chrome 详情（`settingsDetail` 记 `chrome`）由这里画。
 */
function ComputerUseSettings() {
  const plugin = useFeaturePlugin(COMPUTER_USE_PLUGIN_NAME)
  const shell = useShell()
  const detail = useStore(shell.store, settingsDetailOf)
  const chrome = useChromeSettings()
  // Chrome 扩展开不开放跟随能力键的远程可用性：运行中关掉时详情页当场退回电脑操控页
  const chromeEnabled = useFeatureAvailability().available(BROWSER_EXTENSION_PACKAGE)
  const chromeDetail = detail === 'chrome' && chromeEnabled
  if (!plugin) return null
  return <ChromeSettingsProvider value={chrome}>
    {chromeDetail
      ? chrome && <ChromeExtensionDetail model={chrome} />
      : <FeatureDetail row={{ kind: 'feature', plugin }} featureId={COMPUTER_USE_FEATURE_ID} standalone trailing={chrome && <ChromeExtensionGroupView model={chrome} />} />}
  </ChromeSettingsProvider>
}

function FeatureSettingsDetail({ host, featureId }: { host: FeatureHost; featureId: string }) {
  const shell = useShell()
  const owner = useStore(host.registry.store, state => state.registrations.find(registration => registration.feature.id === featureId)?.owner)
  // 直达的设置页与「功能与插件」里那一行的详情是同一页，最前面带开关（一方功能与已安装的第三方插件都是）。
  const row = useFeatureRow(owner)
  // 列表还没读到时先只画插件自己的页，返回与详情页同一规则：上一步是这个功能的功能页时退回去，其余退回「功能与插件」。
  const back = () => shell.backFromFeatureSettings([featureId])
  if (row) return <FeatureDetail row={row} featureId={featureId} />
  return <SettingsParentBack.Provider value={back}><FeatureSlot host={host} kind="settings" featureId={featureId} /></SettingsParentBack.Provider>
}
