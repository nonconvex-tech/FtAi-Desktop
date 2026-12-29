/**
 * 一方插件的内部具名入口（`@ftai/plugin-sdk-internal/app` 的实现）：每个成员在这里直接导出一次。
 * 文件末尾的 `InternalApiCheck` 在编译期核对内部 SDK 声明的每个成员都有实现且类型一致。
 */
import type * as Sdk from '@ftai/plugin-sdk-internal/app'
import type * as Self from './internal-api.ts'
import { useCallback, useMemo } from 'react'
import { useStore, type StoreApi } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { ServerSetup, ServerSetupPhase } from '@/stores/react/server-setup'
import { useApplication } from '@/composables/react/useApplication'
import { useFeatureAvailability } from '@/composables/react/useFeatureAvailability'
import { useShell } from '@/composables/react/useShell'
import { usePluginAccount } from '@/composables/react/usePluginAccount'
import { hasDesktopBridge } from '@/lib/ipc'
import { dialogService } from '@/services/dialog.service'
import { updaterService } from '@/services/updater.service'
import { logger } from '@/lib/logger'
import { registerUpdateCheck } from '@/lib/update-check-registry'
import { trackingService } from '@/services/tracking.service'
import { windowChromeService } from '@/services/window-chrome.service'
import { artifactExportService } from '@/services/artifact-export.service'

export { usePluginHostSession as useEnsureHostSession } from '@/composables/react/usePluginWorkspace'
export { usePluginAccount as useAccount, usePluginPermission as usePermissionPreference } from '@/composables/react/usePluginAccount'
export { usePluginFillComposer as useFillComposer, usePluginNewChat as useNewChat, usePluginStartChat as useStartChat } from '@/composables/react/usePluginChat'
export { usePluginAddableDevices as useAddableDevices, usePluginConnectedDevices as useConnectedDevices } from '@/composables/react/usePluginConnectedDevices'
export {
  usePluginAttachFiles as useAttachFiles,
  usePluginOpenSessionFile as useOpenSessionFile,
  usePluginSessionActivity as useSessionActivity,
  usePluginSessionInProject as useSessionInProject,
  usePluginSourceLabels as useSourceLabels,
} from '@/composables/react/usePluginSessionActivity'
export { InternalUserMark } from '@/components/react/settings/AccountSettings'
export { FeatureOffCard } from '@/components/react/ui/FeaturePage'
export { Facts, Fact } from '@/components/react/ui/Facts'
export { DateRangePicker } from '@/components/react/ui/DateRangePicker'
export { CopyButton, DetailItem, DetailList } from '@/components/react/ui/DetailList'
export { Field } from '@/components/react/ui/Field'
export { Select } from '@/components/react/ui/Select'
export { RecordDialog } from '@/components/react/settings/RecordDialog'
export { RecordList, RecordRow } from '@/components/react/settings/RecordList'
export { resolveDateRange } from '@/lib/date-range'
export { RowFrame } from '@/components/react/ui/RowFrame'
export { CommandBox, DevicePairing } from '@/components/react/remote/DevicePairing'
export { ServerSetupPanel } from '@/components/react/sidebar/AddServerDialog'
export { ChromeExtensionSection as ChromeExtensionGroup } from '@/components/react/settings/BrowserExtensionSettings'
export { openFullDiskAccessSettings } from '@/services/external-link.service'
export { AuxWindow, focusAuxWindow } from '@/components/react/ui/AuxWindow'
export { IconButton } from '@/components/react/ui/IconButton'
export { HostedChat as SessionChat } from '@/components/react/layout/workspace-view'
export { SessionStatusMark } from '@/components/react/sidebar/SidebarParts'
export { PluginMarkdown } from '@/components/react/chat/Markdown'
export { UserMessageBubble } from '@/components/react/chat/UserMessageBubble'
export {
  TranscriptFlow,
  TranscriptRow,
  TranscriptRowDetails,
  TranscriptRowHost,
  TranscriptRowIcon,
  TranscriptRowList,
  TranscriptRowMeta,
  TranscriptRowTitle,
  TranscriptRowVerb,
} from '@/components/react/chat/TranscriptRow'
export { TranscriptCard, TranscriptCardLabel, TranscriptCardSection, TranscriptCode, TranscriptText } from '@/components/react/chat/TranscriptCard'
export { SidebarHeader } from '@/components/react/sidebar/SidebarHeader'
export { SidebarRow } from '@/components/react/sidebar/SidebarRow'
export { SidebarSectionButton } from '@/components/react/sidebar/SidebarSectionTitle'
export { registerInternalSso } from '@/lib/internal-sso-registry'
export { registerManagedModelExtension } from '@/lib/managed-provider-registry'
export { registerSubscriptionProvider } from '@/lib/subscription-providers'
export { provideSubscriptionRemote } from '@/services'
export { registerChatSourceProvider, useChatSourceProviders } from '@/lib/chat-sources-registry'
export { registerMessageFeedOffer, useMessageFeedOffers } from '@/lib/message-feed-offers-registry'
export { registerChatTurnCardProvider } from '@/lib/chat-turn-cards-registry'
export { registerApprovalCardProvider } from '@/lib/approval-cards-registry'
import { isShowing } from '@/lib/shell-place'
export { authorizeInWindow, cancelAuthWindow } from '@/services/auth-window.service'
export { invokeHostCore, streamHostCore } from '@/services/host-core.service'

/** 功能所属插件的包名（详情与内部标记都按它定位）；功能已撤销时为 undefined。 */
function ownerOfFeature(shell: ReturnType<typeof useShell>, featureId: string) {
  return shell.features.registry.store.getState().registrations.find(registration => registration.feature.id === featureId)?.owner
}

const NO_ACTIVE_SERVER_SETUP = createStore(() => ({ active: null as ServerSetup | null }))
const NO_SERVER_SETUP_PHASE = createStore(() => ({ phase: 'done' as ServerSetupPhase }))

export const useInternalFeatureMark: typeof Sdk.useInternalFeatureMark = featureId => {
  const shell = useShell(), availability = useFeatureAvailability()
  const owner = useStore(shell.features.registry.store, state => state.registrations.find(registration => registration.feature.id === featureId)?.owner)
  return owner !== undefined && availability.internalMark(owner)
}

export const useCapabilityAvailable: typeof Sdk.useCapabilityAvailable = key => useFeatureAvailability().available(key)

export const useOpenFeatureDetail: typeof Sdk.useOpenFeatureDetail = () => {
  const shell = useShell()
  return useCallback((featureId: string) => {
    // 详情按插件的包名定位；功能已撤销、找不到插件时停在列表上
    shell.openSettings('features', ownerOfFeature(shell, featureId))
  }, [shell])
}

export const chooseDirectory: typeof Sdk.chooseDirectory = title => dialogService.chooseDirectory(title)

export const useServerSetupSession: typeof Sdk.useServerSetupSession = () => {
  const app = useApplication()
  const manager = app.serverSetup
  const setup = useStore(manager?.store ?? NO_ACTIVE_SERVER_SETUP, (state) => state.active)
  // 接入完成的那一轮留着给面板显示结果，但已经不算进行中
  const active = useStore<StoreApi<{ phase: ServerSetupPhase }>, boolean>(setup?.store ?? NO_SERVER_SETUP_PHASE, (state) => state.phase !== 'done')
  return useMemo(
    () => ({
      active,
      cancel: () => manager?.cancel(),
    }),
    [active, manager],
  )
}

export const useFeatureViewActive: typeof Sdk.useFeatureViewActive = featureId => {
  const shell = useShell()
  return useStore(shell.store, (place) => isShowing(place, { kind: 'feature', id: featureId })
    || !place.settings && place.page.kind === 'mode' && shell.features.modeOf(place.page.id)?.feature.id === featureId)
}

export const useOpenHome: typeof Sdk.useOpenHome = () => {
  const shell = useShell()
  return useCallback(() => shell.openHome(), [shell])
}

export const appUpdater: typeof Sdk.appUpdater = hasDesktopBridge() ? {
  async check() {
    const result = await updaterService.check()
    if (!result?.available) return null
    return { version: result.version, currentVersion: result.currentVersion, action: result.action, releaseNotes: result.releaseNotes ?? null, rawJson: result.rawJson }
  },
  async setIdentity(identity) { await updaterService.setIdentity(identity) },
  async download() { await updaterService.download() },
  async install() { await updaterService.install() },
  async isMeteredNetwork() { return (await updaterService.getNetworkCostStatus()).isMetered },
  getHostWorkStatus: () => updaterService.getHostWorkStatus(),
  getStealthStatus: () => updaterService.getStealthStatus(),
  onMenuCheck: registerUpdateCheck,
  onDownloadProgress: handler => updaterService.onDownloadProgress(({ total, transferred }) => handler({ total, transferred })),
} : null

export const appReleaseNotes: typeof Sdk.appReleaseNotes = __APP_RELEASE_NOTES__
export const flushLogs: typeof Sdk.flushLogs = () => logger.flush()
export const track: typeof Sdk.track = (featureId, name, properties) => trackingService.trackFeatureEvent(featureId, name, properties)
export const useInternalUser: typeof Sdk.useInternalUser = () => usePluginAccount().internal
export const showMainWindow: typeof Sdk.showMainWindow = () => windowChromeService.show()
export const exportArtifactPdf: typeof Sdk.exportArtifactPdf = options => artifactExportService.exportPdf(options)
export const saveArtifactHtml: typeof Sdk.saveArtifactHtml = options => artifactExportService.saveHtml(options)
export const saveArtifactFile: typeof Sdk.saveArtifactFile = options => artifactExportService.saveFile(options)

type Implements<T extends typeof Sdk> = T
export type InternalApiCheck = Implements<typeof Self>
