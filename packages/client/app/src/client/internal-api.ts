/** 一方插件的内部具名入口；所有实现由内部 SDK 的类型逐项核对。 */
import { useCallback, useMemo } from 'react'
import { useStore } from 'zustand'
import { useApplication } from '@/composables/react/useApplication'
import { useFeatureAvailability } from '@/composables/react/useFeatureAvailability'
import { usePluginHostSession } from '@/composables/react/usePluginWorkspace'
import { useShell } from '@/composables/react/useShell'
import { InternalUserMark as InternalUserMarkImpl } from '@/components/react/settings/AccountSettings'
import { ServerSetupPanel as ServerSetupPanelImpl } from '@/components/react/sidebar/AddServerDialog'
import { ChromeExtensionSection } from '@/components/react/settings/BrowserExtensionSettings'
import { featureKey } from '@/lib/feature-ids'
import { usePluginAccount, usePluginPermission } from '@/composables/react/usePluginAccount'
import { usePluginNewChat, usePluginStartChat } from '@/composables/react/usePluginChat'
import { usePluginAddableDevices, usePluginConnectedDevices } from '@/composables/react/usePluginConnectedDevices'
import { usePluginAttachFiles, usePluginOpenSessionFile, usePluginSessionActivity, usePluginSessionInProject, usePluginSourceLabels } from '@/composables/react/usePluginSessionActivity'
import { hasDesktopBridge } from '@/lib/ipc'
import { dialogService } from '@/services/dialog.service'
import { openFullDiskAccessSettings as openFullDiskAccessSettingsImpl } from '@/services/external-link.service'
import { updaterService } from '@/services/updater.service'
import { logger } from '@/lib/logger'
import { trackingService } from '@/services/tracking.service'
import { windowChromeService } from '@/services/window-chrome.service'
import { AuxWindow as AuxWindowImpl, focusAuxWindow as focusAuxWindowImpl } from '@/components/react/ui/AuxWindow'
import { HostedChat } from '@/components/react/layout/workspace-view'
import { SessionStatusMark as SessionStatusMarkImpl } from '@/components/react/sidebar/SidebarParts'
import { registerInternalSso as registerInternalSsoImpl } from '@/lib/internal-sso-registry'
import { registerManagedModelExtension as registerManagedModelExtensionImpl } from '@/lib/managed-provider-registry'
import {
  registerChatSourceProvider as registerChatSourceProviderImpl,
  useChatSourceProviders as useChatSourceProvidersImpl,
} from '@/lib/chat-sources-registry'
import { registerChatTurnCardProvider as registerChatTurnCardProviderImpl } from '@/lib/chat-turn-cards-registry'
import { registerApprovalCardProvider as registerApprovalCardProviderImpl } from '@/lib/approval-cards-registry'
import { authorizeInWindow as authorizeInWindowImpl, cancelAuthWindow as cancelAuthWindowImpl } from '@/services/auth-window.service'
import { invokeHostCore as invokeHostCoreImpl, streamHostCore as streamHostCoreImpl } from '@/services/host-core.service'
import { artifactExportService } from '@/services/artifact-export.service'

const NO_ACTIVE_SERVER_SETUP = {
  getState: () => ({ active: null as unknown }),
  getInitialState: () => ({ active: null as unknown }),
  setState: () => {},
  subscribe: () => () => {},
}

const api: typeof import('@ftai/plugin-sdk-internal/app') = {
  useEnsureHostSession: usePluginHostSession,
  InternalUserMark: InternalUserMarkImpl, usePermissionPreference: usePluginPermission,
  useInternalFeatureMark(featureId) {
    const shell = useShell(), availability = useFeatureAvailability()
    const owner = useStore(shell.features.registry.store, state => state.registrations.find(registration => registration.feature.id === featureId)?.owner)
    return owner !== undefined && availability.internalMark(owner)
  },
  useOpenFeatureDetail() {
    const shell = useShell()
    return useCallback((featureId: string) => {
      // 详情按插件的包名定位；功能已撤销、找不到插件时停在列表上
      const owner = shell.features.registry.store.getState().registrations.find(registration => registration.feature.id === featureId)?.owner
      shell.openSettings('features')
      if (owner) shell.setSettingsDetail(owner)
    }, [shell])
  },
  openFullDiskAccessSettings: openFullDiskAccessSettingsImpl,
  chooseDirectory: title => dialogService.chooseDirectory(title),
  useStartChat: usePluginStartChat,
  useNewChat: usePluginNewChat,
  SessionChat: HostedChat,
  SessionStatusMark: SessionStatusMarkImpl,
  useConnectedDevices: usePluginConnectedDevices,
  useAddableDevices: usePluginAddableDevices,
  ServerSetupPanel: ServerSetupPanelImpl,
  useServerSetupSession() {
    const app = useApplication()
    const manager = app.serverSetup
    const active = useStore(
      manager?.store ?? NO_ACTIVE_SERVER_SETUP,
      (state) => state.active !== null,
    )
    return useMemo(
      () => ({
        active,
        cancel: () => manager?.cancel(),
      }),
      [active, manager],
    )
  },
  ChromeExtensionGroup: ChromeExtensionSection,
  useFeatureViewActive(featureId) {
    const shell = useShell()
    const settingsOpen = useStore(shell.store, (state) => state.settingsOpen)
    const view = useStore(shell.features.store, (state) => state.view)
    return !settingsOpen && view === featureKey(featureId)
  },
  useOpenHome() {
    const shell = useShell()
    return useCallback(() => shell.openHome(), [shell])
  },
  useSessionActivity: usePluginSessionActivity,
  useSourceLabels: usePluginSourceLabels,
  useOpenSessionFile: usePluginOpenSessionFile,
  useSessionInProject: usePluginSessionInProject,
  useAttachFiles: usePluginAttachFiles,
  appUpdater: hasDesktopBridge() ? {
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
    onDownloadProgress: handler => updaterService.onDownloadProgress(({ total, transferred }) => handler({ total, transferred })),
  } : null,
  appReleaseNotes: __APP_RELEASE_NOTES__,
  useAccount: usePluginAccount,
  flushLogs: () => logger.flush(),
  track: (featureId, name, properties) => trackingService.trackFeatureEvent(featureId, name, properties),
  useInternalUser() { return usePluginAccount().internal },
  AuxWindow: AuxWindowImpl,
  focusAuxWindow: focusAuxWindowImpl,
  showMainWindow: () => windowChromeService.show(),
  registerInternalSso: registerInternalSsoImpl,
  registerManagedModelExtension: registerManagedModelExtensionImpl,
  registerChatSourceProvider: registerChatSourceProviderImpl,
  useChatSourceProviders: useChatSourceProvidersImpl,
  registerChatTurnCardProvider: registerChatTurnCardProviderImpl,
  registerApprovalCardProvider: registerApprovalCardProviderImpl,
  authorizeInWindow: authorizeInWindowImpl,
  cancelAuthWindow: cancelAuthWindowImpl,
  invokeHostCore: invokeHostCoreImpl,
  streamHostCore: streamHostCoreImpl,
  exportArtifactPdf: (options) => artifactExportService.exportPdf(options),
  saveArtifactHtml: (options) => artifactExportService.saveHtml(options),
  saveArtifactFile: (options) => artifactExportService.saveFile(options),
}

export const {
  useEnsureHostSession,
  InternalUserMark,
  useInternalFeatureMark,
  useOpenFeatureDetail,
  openFullDiskAccessSettings,
  chooseDirectory,
  useStartChat,
  useNewChat,
  SessionChat,
  SessionStatusMark,
  useConnectedDevices,
  useAddableDevices,
  ServerSetupPanel,
  useServerSetupSession,
  ChromeExtensionGroup,
  useFeatureViewActive,
  useOpenHome,
  useSessionActivity,
  useSourceLabels,
  useOpenSessionFile,
  useSessionInProject,
  useAttachFiles,
  usePermissionPreference,
  appUpdater,
  appReleaseNotes,
  useAccount,
  flushLogs,
  track,
  useInternalUser,
  AuxWindow,
  focusAuxWindow,
  showMainWindow,
  registerInternalSso,
  registerManagedModelExtension,
  registerChatSourceProvider,
  useChatSourceProviders,
  registerChatTurnCardProvider,
  registerApprovalCardProvider,
  authorizeInWindow,
  cancelAuthWindow,
  invokeHostCore,
  streamHostCore,
  exportArtifactPdf,
  saveArtifactHtml,
  saveArtifactFile,
} = api
