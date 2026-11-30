/**
 * 能力包（界面上叫「能力包」，代码里沿用 plugin 的叫法）在桌面端展示和管理时使用的模型：由宿主的能力包列表
 * 加上 Skill、MCP 列表里属于它的条目拼成（stores/plugin.store.ts）。
 * 清单读不出来时为 `error`：能列出、能卸载，不登记任何内容。
 */
export type PluginStatus = "ready" | "error";

export type PluginSourceType = "local" | "git" | "url" | "market" | "marketplace" | "builtin" | "unknown";

export interface PluginCapabilitySummary {
  count: number;
  names: string[];
  summaries?: string[];
  enabled?: boolean[];
}

export interface PluginCapabilities {
  skills: PluginCapabilitySummary;
  mcpServers: PluginCapabilitySummary;
  apps: PluginCapabilitySummary;
  hooks: PluginCapabilitySummary;
}

export interface PluginLocaleData {
  displayName?: string;
  description?: string;
  tags?: string[];
}

export type PluginLocales = Record<string, PluginLocaleData>;

export interface Plugin {
  id: string;
  name: string;
  displayName?: string;
  version: string;
  description: string;
  author?: string;
  category?: string;
  icon?: string;
  enabled: boolean;
  status: PluginStatus;
  error?: string;
  sourceType: PluginSourceType;
  source?: string;
  installPath?: string;
  /** Skill 与 MCP 来自 Skill、MCP 的列表；App 与钩子来自能力包的声明（只列出）。 */
  capabilities: PluginCapabilities;
  locales?: PluginLocales;
  tags?: string[];
}

export interface LocalPluginInstallSource {
  type: "local";
  path: string;
}

export interface GitPluginInstallSource {
  type: "git";
  url: string;
  ref?: string;
  subpath?: string;
}

export interface UrlPluginInstallSource {
  type: "url";
  url: string;
}

export type PluginInstallSource =
  | LocalPluginInstallSource
  | GitPluginInstallSource
  | UrlPluginInstallSource;

/** 安装的结果：装好了，或与已装的同名、什么都没装（交给用户选「另装一份」还是「更新」）。 */
export interface PluginInstallResult {
  plugin?: Plugin;
  conflict?: PluginInstallConflict;
}

export interface PluginInstallConflictCandidate {
  id: string;
  name: string;
  displayName: string;
  sourceType?: string;
  source?: string;
}

export interface PluginInstallConflict {
  candidates: PluginInstallConflictCandidate[];
}

export interface PluginInstallOptions {
  conflictAction?: "installCopy" | "updateExisting";
  targetPluginId?: string;
}

export interface MarketplaceCategoryLocales {
  name?: string;
  description?: string;
}

export interface MarketplaceCategory {
  id: string;
  name: string;
  description?: string;
  icon?: string;
  locales?: Record<string, MarketplaceCategoryLocales>;
}

export interface MarketplacePluginCapabilities {
  skills?: number;
  mcpServers?: number;
  apps?: number;
  hooks?: number;
  mcpServerNames?: string[];
}

export interface MarketplacePlugin {
  id: string;
  name: string;
  displayName?: string;
  version: string;
  description: string;
  author?: string;
  category?: string;
  icon?: string;
  tags?: string[];
  downloadUrl: string;
  downloadType?: "url" | "git";
  gitRef?: string;
  subpath?: string;
  sha256?: string;
  readmeUrl?: string;
  readmeContent?: string;
  capabilities?: MarketplacePluginCapabilities;
  locales?: PluginLocales;
  updatedAt?: string;
}

export interface MarketplaceCatalog {
  version?: string;
  updatedAt?: string;
  categories?: MarketplaceCategory[];
  plugins: MarketplacePlugin[];
}

export type MarketplacePluginStatus = "not_installed" | "installed" | "has_update" | "installing";

export interface MarketplacePluginWithStatus {
  plugin: MarketplacePlugin;
  status: MarketplacePluginStatus;
  installedPlugin?: Plugin;
}

