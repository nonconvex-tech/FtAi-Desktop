import { AccountGate } from '@/components/react/auth/AccountGate'
import { FEATURE_TIPS } from '@/components/react/feature-tips/tips'
import { onDeepLinkUrls, takePendingDeepLinks, showDeepLinkOnboardingRequired } from '@/services/deep-link.service'
import { getInternalSso } from '@/lib/internal-sso-registry'
import { autoMemoryService } from '@/services/auto-memory.service'
import { personalizationService } from '@/services/personalization.service'
import { fetchAiQuotaUsage, fetchCreditOverview, fetchCreditRecords } from '@/services/ai-quota.service'
import { fetchLoginSubjectSubscriptions } from '@/services/account-subscription.service'
import { settingsPreferencesService } from '@/services/settings-preferences.service'
import { importService } from '@/services/import.service'
import {
  getDataSourceMarket,
  installDataSource,
  uninstallDataSource,
  setDataSourceEnabled,
  setDataSourceCategoryEnabled,
  listDataSources,
  getDataSourceEnablement,
  getDataSourceCatalog,
  onDataSourcesChanged,
} from '@/services/data-sources.service'
import {
  getDataSourceCredentialsStatus,
  setDataSourceCredentials,
  clearDataSourceCredentials,
} from '@/services/data-source-credentials.service'
import './styles/index.css'
import './styles/markdown.css'
import 'katex/dist/katex.min.css'
import './styles/react-chat.css'
import './styles/react-intro.css'
import './styles/react-composer.css'
import './styles/react-mcp-apps.css'
import './styles/react-browser.css'
import './styles/react-agent-view.css'
import './styles/react-panels.css'
import { createReactRenderer } from '@/lib/react-renderer'
import { ReactErrorBoundary } from '@/lib/react-error-boundary'
import {
  goalService,
  subAgentService,
  authService,
  browserToolBridge,
  chatService,
  projectService,
  providerService,
  sessionService,
  appearanceService,
  appMenuService,
  lifelineService,
  notificationService,
  persistenceService,
  reportService,
  tableExportService,
  loadStockQuote,
  loadStockSeries,
  attachmentService,
  browserToolService,
  browserStorageService,
  networkProxyService,
  remoteDeviceService,
  activityService,
  agentPresetsService,
  commandService,
  credentialAccessService,
  credentialStoreService,
  featureAvailabilityService,
  pluginManagerService,
  pluginTrustService,
  storageUsageService,
  trackingService,
} from '@/services'
import { scheduleService } from '@/services/schedule.service'
import { ftaiSchedule } from '@/services/rust/schedule.rust'
import { releaseChromeGroup } from '@/services/chrome-group-release'
import { fileViewerService } from '@/services/file-viewer.service'
import { updaterService } from '@/services/updater.service'
import { resolveExternalResourceTarget, openExternalResource, revealInFolder, openInSystemBrowser } from '@/services/external-link.service'
import { turnChangesService } from '@/services/turn-changes.service'
import { listWebOpenTargets, openWebResourceWith, resolveBuiltInBrowserUrl } from '@/services/web-open.service'
import { listDocumentOpenTargets, openDocumentWith } from '@/services/document-open.service'
import { skillService } from '@/services/skill.service'
import { fetchMarketplaceCatalog } from '@/services/plugin-marketplace.service'
import { pluginService } from '@/services/plugin.service'
import { mcpService } from '@/services/mcp.service'
import { browserLocalServicesService } from '@/services/browser-local-services.service'
import { browserGuestService } from '@/services/browser-guest.service'
import { browserAgentService } from '@/services/browser-agent.service'
import { browserExternalService } from '@/services/browser-external.service'
import { downloadMcpAppFiles } from '@/services/mcp-app-download.service'
import { workspaceFilesService } from '@/services/workspace-files.service'
import { fileWatchService } from '@/services/file-watch.service'
import { documentPreviewService } from '@/services/document-preview.service'
import { listFileOpenTargets, openFileWith, openWorkspace } from '@/services/workspace-launcher.service'
import { workbenchPreferencesService } from '@/services/workbench-preferences.service'
import { worktreeService } from '@/services/worktree.service'
import { getPathForFile } from '@/lib/ipc'
import { createApplication } from '@/stores/react/application'
import { initRendererSentry } from '@/lib/sentry'
import { installFrontendLogging, logger } from '@/lib/logger'
import { createLifetime } from '@/lib/lifetime'
import { isMac } from '@/lib/platform'
import { bindServiceMessages } from '@/i18n'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { windowChromeService } from '@/services/window-chrome.service'
import { dialogService } from '@/services/dialog.service'
import { appService } from '@/services/app.service'
import { gitService } from '@/services/git.service'
import { layoutPreferencesService } from '@/services/layout-preferences.service'
import { panelPreferencesService } from '@/services/panel-preferences.service'
import { AppShell, RuntimeFailure } from '@/components/react/AppShell'
import type { FeaturePlatform } from './feature-service'

export function createAppRenderer(platform: FeaturePlatform) {
  return createReactRenderer(() => {
    const lifetime = createLifetime(error => logger.error('[react] cleanup failed', error))
    try {
      // 日志先于业务初始化接通，卸载时最后释放，覆盖资源清理阶段的异常。
      lifetime.add(initRendererSentry())
      lifetime.add(installFrontendLogging())
      if (!isMac) document.documentElement.classList.add('platform-non-macos')
      const application = createApplication({
        accountWindow: windowChromeService,
        authPolicy: () => appService.getAuthPolicy(),
        worktreeSettings: { worktree: worktreeService, persistence: persistenceService },
        importSettings: { importer: importService, persistence: persistenceService, refresh: () => sessionService.refresh() },
        dataSourcesSettings: { data: { getDataSourceMarket, installDataSource, uninstallDataSource, setDataSourceEnabled, setDataSourceCategoryEnabled, onDataSourcesChanged }, credentials: { status: getDataSourceCredentialsStatus, set: setDataSourceCredentials, clear: clearDataSourceCredentials } },
        modelsSettings: { provider: providerService, openExternal: openInSystemBrowser },
        personalization: { personalization: personalizationService, memory: autoMemoryService },
        networkSettings: { network: networkProxyService, preferences: settingsPreferencesService },
        storageSettings: {
          measure: () => storageUsageService.measure(),
          features: () => pluginManagerService.listFeaturePlugins(),
          plugins: () => pluginManagerService.pluginStorage(),
          removePluginData: (name) => pluginManagerService.removePluginData(name),
          market: () => pluginManagerService.market(),
        },
        personalSettings: { auth: authService, memory: autoMemoryService, quota: fetchAiQuotaUsage, creditRecords: { page: fetchCreditRecords, overview: fetchCreditOverview }, plans: fetchLoginSubjectSubscriptions, version: () => appService.getVersion(), openExternal: openInSystemBrowser, probe: url => networkProxyService.probe(url), getSso: getInternalSso },
        automations: {
          schedules: scheduleService, session: sessionService, tracking: trackingService,
          suggestions: {
            persistence: persistenceService,
            suggest: ftaiSchedule.suggest,
            memories: async () => await autoMemoryService.isEnabled() ? autoMemoryService.list({ scope: 'account' }) : [],
          },
        },
        capabilityLinks: {
          onUrls: onDeepLinkUrls,
          takePending: takePendingDeepLinks,
          onboardingRequired: showDeepLinkOnboardingRequired,
          origins: () => getInternalSso()?.origins() ?? Promise.resolve([]),
          setOrigins: origins => {
            const sso = getInternalSso()
            return sso ? sso.setOrigins(origins) : Promise.reject(new Error('internal_sso_unavailable'))
          },
          probe: url => networkProxyService.probe(url),
        },
        capabilities: { packs: pluginService, skills: skillService, mcp: mcpService, market: fetchMarketplaceCatalog, chooseDirectory: title => dialogService.chooseDirectory(title), openExternal: openInSystemBrowser, tracking: trackingService },
        pluginManagement: pluginManagerService,
        tracking: trackingService,
        activity: activityService,
        credentialAccess: credentialAccessService,
        credentialStore: credentialStoreService,
        pluginTrust: pluginTrustService,
        agentPresets: agentPresetsService,
        featureAvailability: featureAvailabilityService,
        hostCommands: commandService,
        goal: goalService, subAgent: subAgentService, auth: authService, provider: providerService, project: projectService,
        stockCards: { quote: loadStockQuote, series: loadStockSeries, chat: chatService },
        session: sessionService, chat: chatService, browser: browserToolBridge,
        worktrees: { worktree: worktreeService, git: gitService, chat: chatService },
        remoteDevices: remoteDeviceService,
        openServerVerification: openInSystemBrowser,
        autoArchive: { read: () => settingsPreferencesService.autoArchiveDays(), write: days => settingsPreferencesService.setAutoArchiveDays(days) },
        workbench: { files: fileViewerService, tree: workspaceFilesService, git: gitService, watch: fileWatchService, documents: documentPreviewService, changes: turnChangesService, launcher: { targets: listFileOpenTargets, file: openFileWith, workspace: openWorkspace }, preferences: workbenchPreferencesService },
        sending: { worktree: worktreeService },
        sessionOperations: { schedules: scheduleService, worktree: worktreeService, releaseChromeGroup },
        browserSettings: { persistence: persistenceService, guest: browserGuestService, storage: browserStorageService, chrome: browserExternalService, permissions: browserToolBridge, local: browserLocalServicesService, window: windowChromeService, openExternal: openInSystemBrowser },
        browserRuntime: { execution: browserToolService, guest: browserGuestService, agent: browserAgentService, chrome: browserExternalService, permission: browserToolBridge.requestPermission },
        mcpApps: { mcp: mcpService, download: downloadMcpAppFiles },
        composer: { attachments: attachmentService, pathForFile: getPathForFile, chat: chatService, packs: pluginService, mcp: mcpService,
          files: workspaceFilesService, data: { list: listDataSources, enablement: getDataSourceEnablement, catalog: getDataSourceCatalog, onChanged: onDataSourcesChanged }, provider: providerService },
        content: { files: fileViewerService, links: { resolve: resolveExternalResourceTarget, open: openExternalResource, reveal: revealInFolder }, changes: turnChangesService,
          web: { targets: listWebOpenTargets, open: openWebResourceWith, resolve: resolveBuiltInBrowserUrl }, documents: { targets: listDocumentOpenTargets, open: openDocumentWith },
          chat: chatService, report: reportService, tables: tableExportService, schedules: scheduleService, attachments: attachmentService },
        lifeline: lifelineService,
        foundation: {
          appearance: appearanceService, persistence: persistenceService, menu: appMenuService,
          notifications: notificationService,
          quit: () => appService.quit(),
          // 插件作用域跟随同一代应用偏好；服务翻译在下方绑定到实际应用实例。
          onLocaleChange: preference => { platform.messages.apply(preference) },
        },
      })
      lifetime.add(bindServiceMessages(application.foundation.messages))
      lifetime.add(() => application.dispose())
      // 浏览器关闭事件无法等待异步 IPC；提前发出草稿（含按了发送但还在等准备的）的最后一份快照与文件编辑里还没自动保存的改动，正常卸载仍由各自的 store 收尾。
      const flushUnsaved = () => {
        application.workbench?.files.flush()
        application.sending.recallPending()
        void application.workspace.flushLocal().catch(error => logger.warn('[react] draft flush failed', error))
      }
      window.addEventListener('beforeunload', flushUnsaved)
      lifetime.add(() => window.removeEventListener('beforeunload', flushUnsaved))
      // 空闲静默更新会重启应用：有没保存的文件改动时让主进程先等着
      const files = application.workbench?.files
      if (files) {
        const report = ({ unsaved }: { unsaved: boolean }) => {
          void updaterService.setUnsavedFiles(unsaved).catch(error => logger.warn('[react] unsaved files report failed', error))
        }
        report(files.store.getState())
        lifetime.add(files.store.subscribe(report))
      }
      const features = createFeatureHost(platform.registry, application)
      lifetime.add(() => features.dispose())
      const shell = createShell(application, features, () => windowChromeService.close(), { window: windowChromeService, git: gitService, layoutPreferences: layoutPreferencesService, panelPreferences: panelPreferencesService, sidebar: { project: projectService, files: workspaceFilesService, homeDirectory: () => appService.getHomeDirectory(), chooseDirectory: title => dialogService.chooseDirectory(title), reveal: revealInFolder, schedules: scheduleService, git: gitService }, tips: { features: FEATURE_TIPS, persistence: persistenceService, version: __APP_VERSION__ }, tracking: trackingService })
      lifetime.add(() => shell.dispose())
      return {
        content: <ApplicationProvider application={application}>
            <CoreMessagesProvider messages={application.foundation.messages}>
              <TooltipProvider>
                <ReactErrorBoundary onError={error => application.fail(error)} fallback={<RuntimeFailure shell={shell} />}>
                  <AccountGate><AppShell application={application} features={features} shell={shell} /></AccountGate>
                </ReactErrorBoundary>
              </TooltipProvider>
            </CoreMessagesProvider>
          </ApplicationProvider>,
        dispose: () => lifetime.dispose(),
      }
    } catch (error) {
      lifetime.dispose()
      throw error
    }
  })
}
