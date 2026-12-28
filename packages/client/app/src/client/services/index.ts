/** service 统一出口：UI 与 store 只依赖这里导出的接口与实例，不直接引用具体实现文件。 */
import { authServiceRust } from "./rust/auth.service.rust";
import { chatServiceRust } from "./rust/chat.service.rust";
import { goalServiceRust } from "./rust/goal.service.rust";
import { providerServiceRust } from "./rust/provider.service.rust";
import { projectServiceRust, sessionServiceRust } from "./rust/session.service.rust";
import { subAgentServiceRust } from "./rust/sub-agent.service.rust";
import type { AuthService } from "./auth.service";
import type { ChatService } from "./chat.service";
import type { GoalService } from "./goal.service";
import type { ProjectService } from "./project.service";
import type { ProviderService } from "./provider.service";
import type { SessionService } from "./session.service";
import type { SubAgentService } from "./sub-agent.service";

export { persistenceServiceElectron as persistenceService } from "./impl/persistence.service.electron";

/** 会话与对话组（会话、项目、对话、Goal、子 agent、模型目录、账号）都接 Rust 宿主（docs/architecture.md 线 D 的对话组切换）。 */
export const chatService: ChatService = chatServiceRust;
export const goalService: GoalService = goalServiceRust;
export const sessionService: SessionService = sessionServiceRust;
/** 远程设备（这台桌面端当控制端），见 rust/remote-devices.ts。 */
export { remoteDeviceService } from "./rust/remote-devices";
export { provideSubscriptionRemote } from "./rust/plugin-remote.rust";
export const projectService: ProjectService = projectServiceRust;
export const providerService: ProviderService = providerServiceRust;
export const subAgentService: SubAgentService = subAgentServiceRust;
export const authService: AuthService = authServiceRust;
/** 只给应用的入口（client/index.ts）：这一行撤销时结束这一代到 Rust 宿主的连接与常驻订阅。 */
export { releaseRustClient } from "./rust/rust-client";
export { browserToolServiceDesktop as browserToolService } from "./desktop/browser-tool";
export { reportService } from "./report.service";
export { tableExportService } from "./table-export.service";
export { loadStockQuote, loadStockSeries } from "./stock-quote.service";
// 插件（npm 包）：「功能与插件」页的第三方插件与一方插件；与下面的 pluginService（能力包）是两个概念
export { PluginManagerError } from "./plugin-manager.service";
export { pluginManagerServiceRust as pluginManagerService } from "./rust/plugin-manager.rust";
// 插件读别人保管的凭据要用户允许：提示与「功能与插件」页的允许、撤销
export { credentialAccessServiceRust as credentialAccessService } from "./rust/credential-access.rust";
export { credentialStoreServiceRust as credentialStoreService } from "./rust/credential-store.rust";
// 「插件权限」：插件能否切到完全访问、插件网页接口收的可信 Host
export { pluginTrustServiceRust as pluginTrustService } from "./rust/plugin-trust.rust";
// Agent 预设：名册与默认预设
export { agentPresetsServiceRust as agentPresetsService } from "./rust/agent-presets.rust";
export { featureAvailabilityServiceRust as featureAvailabilityService } from "./rust/feature-availability.rust";
export { attachmentServiceDesktop as attachmentService } from "./desktop/attachment.service.desktop";
export { McpError, mcpService } from "./mcp.service";
export { SkillError, skillService } from "./skill.service";
export { commandService } from "./command.service";
export { PackServiceError, pluginService } from "./plugin.service";
export { AutoMemoryError, autoMemoryService } from "./auto-memory.service";
export {
  NetworkProxyError,
  formatResolvedProxies,
  localizeNetworkProxyError,
  localizeVerdict,
  networkProxyService,
} from "./network-proxy.service";
export { trackingService } from "./tracking.service";
export { activityService } from "./account-host";
export { storageUsageService } from "./storage-usage.service";
export { importService } from "./import.service";
export { browserFoundationServiceDesktop as browserFoundationService } from "./desktop/browser-foundation.service.desktop";
export { browserStorageServiceDesktop as browserStorageService } from "./desktop/browser-storage.service.desktop";
export { notificationService, DefaultNotificationService } from "./notification.service";
export {
  fetchMarketplaceCatalog,
  compareVersions,
} from "./plugin-marketplace.service";

export type { ChatService, ChatStreamEvent } from "./chat.service";
export type { GoalCreateRequest, GoalService } from "./goal.service";
export type { ManagedPlugin, PluginManagerErrorCode, PluginManagerService, FeaturePlugin, MarketCategory, MarketLocalized, MarketPlugin, MarketStatus, MarketVersion, PluginMarket, PluginRegistry } from "./plugin-manager.service";
export type { AutoWakePaused, BackgroundJobSummary, BackgroundState, SubAgentResumeOutcome, SubAgentService, SubAgentStatus } from "./sub-agent.service";
export type { AttachmentService, AttachmentSelectionResult } from "./attachment.service";
export type { ProviderService } from "./provider.service";
export type { AuthService } from "./auth.service";
export type { HostProject, ProjectCatalog, ProjectService } from "./project.service";
export { ProjectNameConflictError } from "./project.service";
export type { HostSession, ModelChoice, SessionCatalog, SessionService } from "./session.service";
export type { ImportedLocalState, ImportedLocalStates, ImportFailure, ImportReport, ImportReportItem, ImportState, ImportStatus, ImportStepProgress } from "./import.service";
export type { SkillEntry, SkillErrorCode, SkillInstallSource, SkillIssue, SkillIssueCode, SkillList } from "./skill.service";
export type {
  InstalledPackScope,
  PackApp,
  PackEntry,
  PackError,
  PackErrorCode,
  PackHook,
  PackInstallOrigin,
  PackInstallResult,
  PackInstallSource,
  PackMarket,
  PackMarketCapabilities,
  PackMarketCategory,
  PackMarketEntry,
  PackMarketSource,
  PackMarketStatus,
  PackMarketVersion,
} from "./plugin.service";
export type { AutoMemoryErrorCode } from "./auto-memory.service";
export type { ProbeView, ProxyConfigInput, ProxyConfigView, ProxyMode, ResolvedProxyView } from "./network-proxy.service";
export type { ReportService } from "./report.service";
export type { StorageCategoryUsage, StorageCoreCategory } from "./storage-usage.service";
export type { TableExportService } from "./table-export.service";
export type {
  NotificationService,
  AppNotificationOptions,
  TurnCompletedNotificationParams,
  ApprovalRequiredNotificationParams,
  AutomationCompletedNotificationParams,
} from "./notification.service";
export type { ChatTurnStats, TrackingFeatureKey, TrackingService } from "./tracking.service";
export type { BrowserFoundationService } from "./browser-foundation.service";
export { BrowserFoundationServiceError } from "./browser-foundation.service";
export type {
  BrowserStorageDescriptor,
  BrowserStorageClearRequest,
  BrowserStorageClearResult,
  BrowserStorageService,
} from "./browser-storage.service";

export { appearanceService } from "./appearance.service";

export { browserToolBridge } from './browser-tool-bridge.service'
export { appMenuService } from './app-menu.service'
export { lifelineService } from './lifeline.service'
