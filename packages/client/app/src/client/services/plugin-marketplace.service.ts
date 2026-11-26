/**
 * 插件市场服务：解析宿主取回的官方市场索引，并提供版本比对功能。
 *
 * 市场配置与索引都由 Rust 宿主的核心插件 packs 取（apps/rust-host/plugins/packs；配置以登录身份向服务端取，令牌不出宿主），
 * 这里只做规范化。
 */
import type { PackOfficialMarket } from "@/types/host/packs";
import { logger } from "@/lib/logger";
import { ftaiPacks } from "@/services/rust/packs.rust";
import { RustHostError } from "@/services/rust/rust-client";
import type {
  MarketplaceCatalog,
  MarketplaceCategory,
  MarketplacePlugin,
} from "@/types/plugin";

export type MarketplaceErrorCode =
  | "invalid_url"
  | "http_error"
  | "timeout"
  | "too_large"
  | "invalid_json"
  | "fetch_failed"
  | "unavailable";

const MARKETPLACE_ERROR_CODES: readonly MarketplaceErrorCode[] = [
  "invalid_url",
  "http_error",
  "timeout",
  "too_large",
  "invalid_json",
  "fetch_failed",
  "unavailable",
];

/**
 * 市场索引请求失败。
 *
 * `message` 只承载排查信息，展示层一律通过 `code` 映射多语言文案。
 */
export class MarketplaceError extends Error {
  readonly code: MarketplaceErrorCode;

  constructor(code: MarketplaceErrorCode, message?: string) {
    super(message ?? `Marketplace request failed with error code: ${code}`);
    this.name = "MarketplaceError";
    this.code = code;
  }
}

function toMarketplaceErrorCode(code: unknown): MarketplaceErrorCode {
  return MARKETPLACE_ERROR_CODES.find((known) => known === code) ?? "fetch_failed";
}

/**
 * 将任意异常归一为可直接映射多语言文案的错误码，供展示层使用。
 */
export function marketplaceErrorCode(error: unknown): MarketplaceErrorCode {
  return error instanceof MarketplaceError ? error.code : "fetch_failed";
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * 比较两个语义化版本号。
 *
 * @returns 若 v1 > v2 返回 1；若 v1 < v2 返回 -1；相等返回 0
 */
export function compareVersions(v1: string, v2: string): number {
  if (v1 === v2) return 0;
  if (!v1) return -1;
  if (!v2) return 1;

  const cleanV1 = v1.trim().replace(/^[vV]/, "");
  const cleanV2 = v2.trim().replace(/^[vV]/, "");

  const parts1 = cleanV1.split(/[-+]/)[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const parts2 = cleanV2.split(/[-+]/)[0].split(".").map((n) => Number.parseInt(n, 10) || 0);

  const maxLength = Math.max(parts1.length, parts2.length, 3);
  for (let i = 0; i < maxLength; i++) {
    const num1 = parts1[i] ?? 0;
    const num2 = parts2[i] ?? 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }

  return 0;
}

function normalizeCategory(raw: unknown): MarketplaceCategory | null {
  if (typeof raw === "string" && raw.trim()) {
    return { id: raw.trim(), name: raw.trim() };
  }
  if (!isRecord(raw)) return null;
  const id = stringValue(raw.id).trim() || stringValue(raw.key).trim() || stringValue(raw.name).trim();
  if (!id) return null;
  return {
    id,
    name: stringValue(raw.name).trim() || id,
    description: typeof raw.description === "string" ? raw.description : undefined,
    icon: typeof raw.icon === "string" ? raw.icon : undefined,
    locales: isRecord(raw.locales) ? (raw.locales as MarketplaceCategory["locales"]) : undefined,
  };
}

/**
 * 根据市场目录 URL 或 Catalog 对象推导市场 Git 仓库地址。
 * 若无法从已知格式或显式声明中推导，则返回 undefined，一切依赖市场配置或清单元数据。
 */
export function inferGitRepoUrl(urlOrCatalog?: unknown): string | undefined {
  if (typeof urlOrCatalog === "string") {
    const rawUrl = urlOrCatalog.trim();
    const gitcodeMatch = rawUrl.match(/^https?:\/\/raw\.gitcode\.com\/([^/]+)\/([^/]+)/);
    if (gitcodeMatch) {
      return `https://gitcode.com/${gitcodeMatch[1]}/${gitcodeMatch[2]}.git`;
    }
    const githubMatch = rawUrl.match(/^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)/);
    if (githubMatch) {
      return `https://github.com/${githubMatch[1]}/${githubMatch[2]}.git`;
    }
    const gitlabMatch = rawUrl.match(/^https?:\/\/gitlab\.com\/([^/]+)\/([^/]+)/);
    if (gitlabMatch) {
      return `https://gitlab.com/${gitlabMatch[1]}/${gitlabMatch[2]}.git`;
    }
    if (
      rawUrl.endsWith(".git") ||
      rawUrl.startsWith("git@") ||
      rawUrl.startsWith("git://") ||
      rawUrl.startsWith("ssh://")
    ) {
      return rawUrl;
    }
  } else if (isRecord(urlOrCatalog)) {
    const repo = stringValue(urlOrCatalog.repository) || stringValue(urlOrCatalog.repo);
    if (repo && (repo.startsWith("http://") || repo.startsWith("https://") || repo.startsWith("git@"))) {
      return repo.trim();
    }
    if (isRecord(urlOrCatalog.owner)) {
      const ownerUrl = stringValue(urlOrCatalog.owner.url);
      if (
        ownerUrl &&
        (ownerUrl.endsWith(".git") ||
          ownerUrl.startsWith("http://") ||
          ownerUrl.startsWith("https://") ||
          ownerUrl.startsWith("git@"))
      ) {
        return ownerUrl.trim();
      }
    }
  }
  return undefined;
}

/**
 * 读取作者名称，兼容字符串与 `{ name }` 对象两种清单写法。
 */
function authorName(raw: unknown): string | undefined {
  if (typeof raw === "string") {
    return raw.trim() || undefined;
  }
  if (isRecord(raw)) {
    return stringValue(raw.name).trim() || undefined;
  }
  return undefined;
}

function normalizePlugin(
  raw: unknown,
  defaultRepoUrl?: string,
  sourceUrl?: string,
): MarketplacePlugin | null {
  if (!isRecord(raw)) return null;

  if (raw.id !== undefined && typeof raw.id === "string" && !raw.id.trim()) {
    return null;
  }
  if (raw.name !== undefined && typeof raw.name === "string" && !raw.name.trim()) {
    return null;
  }

  const rawId = stringValue(raw.id).trim();
  const rawName = stringValue(raw.name).trim();
  const id = rawId || rawName;
  const name = rawName || rawId;

  let downloadUrl = "";
  let downloadType: "url" | "git" = "url";
  let gitRef: string | undefined = undefined;
  let subpath: string | undefined = undefined;

  // 1. 如果 raw.source 为对象形式 (支持 git-subdir, url 等标准 marketplace 载荷)
  if (isRecord(raw.source)) {
    const sourceObj = raw.source;
    const sourceUrl = stringValue(sourceObj.url).trim();
    const sourcePath = stringValue(sourceObj.path).trim();

    if (sourcePath) {
      // path 始终表示仓库内的子目录，与 url 是否以 .git 结尾无关
      subpath = sourcePath.replace(/^\.\//, "").trim();
    }
    // 未声明 url 时按 monorepo 子目录处理，下载源回退到市场仓库地址
    downloadUrl = sourceUrl || (subpath ? defaultRepoUrl ?? "" : "");
    if (typeof sourceObj.ref === "string" && sourceObj.ref.trim()) {
      gitRef = sourceObj.ref.trim();
    }
    if (sourceObj.source === "git" || sourceObj.source === "git-subdir") {
      downloadType = "git";
    }
  } else if (typeof raw.source === "string" && raw.source.trim()) {
    const srcStr = raw.source.trim();
    if (srcStr.startsWith("http://") || srcStr.startsWith("https://") || srcStr.startsWith("git@")) {
      downloadUrl = srcStr;
    } else {
      // 相对路径（如 "./plugins/notion" 或 "plugins/gitlab"）
      const rawSubpath = srcStr.replace(/^\.\//, "").trim();
      subpath = rawSubpath;
      if (defaultRepoUrl) {
        downloadUrl = defaultRepoUrl;
        downloadType = "git";
      }
    }
  }

  // 2. 补充从 downloadUrl / url / repository 读取
  if (!downloadUrl) {
    downloadUrl = stringValue(raw.downloadUrl).trim() || stringValue(raw.url).trim();
  }
  if (!downloadUrl && stringValue(raw.repository).trim()) {
    const repo = stringValue(raw.repository).trim();
    if (repo.startsWith("http://") || repo.startsWith("https://") || repo.startsWith("git@")) {
      downloadUrl = repo;
      downloadType = "git";
    }
  }

  if (!id || !name || !downloadUrl) {
    return null;
  }

  // 3. 判断 downloadType (git vs url)
  if (
    raw.downloadType === "git" ||
    Boolean(subpath) ||
    downloadUrl.endsWith(".git") ||
    downloadUrl.includes("github.com/") ||
    downloadUrl.includes("gitlab.com/") ||
    downloadUrl.includes("gitcode.com/") ||
    downloadUrl.includes("gitee.com/") ||
    downloadUrl.startsWith("git@")
  ) {
    downloadType = "git";
  }

  if (typeof raw.gitRef === "string" && raw.gitRef.trim()) {
    gitRef = raw.gitRef.trim();
  }
  if (typeof raw.subpath === "string" && raw.subpath.trim()) {
    subpath = raw.subpath.trim();
  }

  // 扩展能力兼容两种来源：
  // 1. 标准 marketplace 载荷的 `capabilities` 计数对象；
  // 2. 官方 registry 直接在插件条目顶层声明的 `skills` 数组与 `mcpServers` 对象（与 market.schema 一致）。
  const rawCapabilities = isRecord(raw.capabilities) ? raw.capabilities : {};
  const rawSkills = Array.isArray(raw.skills)
    ? raw.skills.filter((item): item is string => typeof item === "string")
    : [];
  const rawMcpServers = isRecord(raw.mcpServers) ? raw.mcpServers : undefined;
  const mcpServerKeys = rawMcpServers ? Object.keys(rawMcpServers) : [];

  const skillsCount =
    typeof rawCapabilities.skills === "number"
      ? rawCapabilities.skills
      : Array.isArray(rawCapabilities.skills)
        ? rawCapabilities.skills.length
        : rawSkills.length || undefined;

  const mcpServersCount =
    typeof rawCapabilities.mcpServers === "number"
      ? rawCapabilities.mcpServers
      : Array.isArray(rawCapabilities.mcpServers)
        ? rawCapabilities.mcpServers.length
        : mcpServerKeys.length || undefined;

  const capabilities = {
    skills: skillsCount,
    mcpServers: mcpServersCount,
    apps: typeof rawCapabilities.apps === "number" ? rawCapabilities.apps : (Array.isArray(rawCapabilities.apps) ? rawCapabilities.apps.length : undefined),
    hooks: typeof rawCapabilities.hooks === "number" ? rawCapabilities.hooks : (Array.isArray(rawCapabilities.hooks) ? rawCapabilities.hooks.length : undefined),
    mcpServerNames: Array.isArray(rawCapabilities.mcpServerNames)
      ? rawCapabilities.mcpServerNames.filter((item): item is string => typeof item === "string")
      : mcpServerKeys.length > 0
        ? mcpServerKeys
        : undefined,
  };

  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((item): item is string => typeof item === "string")
    : undefined;

  let icon: string | undefined;
  if (typeof raw.icon === "string" && raw.icon.trim()) {
    const rawIcon = raw.icon.trim();
    if (rawIcon.startsWith("https://") || rawIcon.startsWith("data:image/")) {
      icon = rawIcon;
    } else if (defaultRepoUrl && defaultRepoUrl.includes("github.com/")) {
      const match = defaultRepoUrl.match(/github\.com\/([^/]+)\/([^/.]+)/);
      if (match) {
        icon = `https://raw.githubusercontent.com/${match[1]}/${match[2]}/main/${rawIcon.replace(/^(\.\/|\.\.\/)+/, "")}`;
      } else if (sourceUrl && sourceUrl.startsWith("https://")) {
        try {
          icon = new URL(rawIcon, sourceUrl).toString();
        } catch {
          icon = rawIcon;
        }
      } else {
        icon = rawIcon;
      }
    } else if (sourceUrl && sourceUrl.startsWith("https://")) {
      try {
        icon = new URL(rawIcon, sourceUrl).toString();
      } catch {
        icon = rawIcon;
      }
    } else {
      icon = rawIcon;
    }
  }

  return {
    id,
    name,
    displayName: typeof raw.displayName === "string" ? raw.displayName : undefined,
    version: stringValue(raw.version, "1.0.0").trim() || "1.0.0",
    description: stringValue(raw.description),
    author: authorName(raw.author),
    category: typeof raw.category === "string" ? raw.category : undefined,
    icon,
    tags,
    downloadUrl,
    downloadType,
    gitRef,
    subpath,
    sha256: typeof raw.sha256 === "string" ? raw.sha256 : undefined,
    readmeUrl: typeof raw.readmeUrl === "string" ? raw.readmeUrl : undefined,
    readmeContent: typeof raw.readmeContent === "string" ? raw.readmeContent : undefined,
    capabilities,
    locales: isRecord(raw.locales) ? (raw.locales as MarketplacePlugin["locales"]) : undefined,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined,
  };
}

/**
 * 将任意 JSON 结构规整化为 MarketplaceCatalog 结构。
 */
export function normalizeMarketplaceCatalog(raw: unknown, sourceUrl?: string): MarketplaceCatalog {
  if (!isRecord(raw) && !Array.isArray(raw)) {
    return { plugins: [] };
  }

  // 优先按索引地址推导仓库；地址形态无法推导时，回退到清单自身声明的 repository / owner.url，
  // 否则自建域名托管的索引会让所有相对路径插件因缺少下载源被静默丢弃。
  const defaultRepoUrl = inferGitRepoUrl(sourceUrl) ?? inferGitRepoUrl(raw);

  if (Array.isArray(raw)) {
    const plugins = raw
      .map((item) => normalizePlugin(item, defaultRepoUrl, sourceUrl))
      .filter((p): p is MarketplacePlugin => p !== null);
    return { plugins };
  }

  const rawPlugins = Array.isArray(raw.plugins)
    ? raw.plugins
    : Array.isArray(raw.items)
      ? raw.items
      : Array.isArray(raw.data)
        ? raw.data
        : [];

  const plugins = rawPlugins
    .map((item) => normalizePlugin(item, defaultRepoUrl, sourceUrl))
    .filter((p): p is MarketplacePlugin => p !== null);

  const rawCategories = Array.isArray(raw.categories) ? raw.categories : [];
  const categories = rawCategories
    .map(normalizeCategory)
    .filter((c): c is MarketplaceCategory => c !== null);

  return {
    version: typeof raw.version === "string" ? raw.version : undefined,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined,
    categories: categories.length > 0 ? categories : undefined,
    plugins,
  };
}

/**
 * 宿主拉取市场索引的失败翻成 MarketplaceError：`ftai-market/<码>` 换成下划线写法归类（认不出的为 `fetch_failed`），
 * `details.message` 为排查信息，没有时用宿主的说明（错误码与 details 照 0.12 的 market.ts）。
 */
function fail(code: string, message: string, details: unknown): never {
  const kind = code.startsWith("ftai-market/") ? code.slice("ftai-market/".length).replace(/-/g, "_") : "";
  const detail = (details as { message?: unknown } | undefined)?.message;
  throw new MarketplaceError(toMarketplaceErrorCode(kind), typeof detail === "string" ? detail : message);
}

/**
 * 等宿主拉取的市场索引（能力包与数据源两个插件各给自己的市场一个方法，规则相同，见 apps/rust-host/crates/install-source 的 market.rs）。
 * 由宿主出网而不是渲染进程直接 fetch：避开 Chromium 的同源策略（CORS），并与其余远程下载一样走「设置 > 网络」的代理。
 * 宿主的失败（`RustHostError`）抛 MarketplaceError：`code` 供界面归类（取不到市场配置为 `unavailable`），`message` 为排查信息；
 * 撤销等其余异常原样抛出。
 */
export async function rescueMarketIndex<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (error instanceof RustHostError) return fail(error.code, error.message, error.details);
    throw error;
  }
}

/** 官方能力包市场的索引；服务端未配置市场时为 null。 */
async function officialMarket(signal?: AbortSignal): Promise<PackOfficialMarket | null> {
  return rescueMarketIndex(ftaiPacks.officialMarket(signal));
}

/**
 * 读取官方插件市场的完整 Catalog：宿主按身份取市场配置（公共或内部市场），配置是地址时再拉取那份索引；
 * 服务端未配置市场时返回 null。
 */
export async function fetchMarketplaceCatalog(
  options: { signal?: AbortSignal } = {},
): Promise<MarketplaceCatalog | null> {
  let market: PackOfficialMarket | null;
  try {
    market = await officialMarket(options.signal);
  } catch (error) {
    // 市场加载失败属外部服务或网络抖动，上层视图层已承接错误展示与重试交互
    if (!options.signal?.aborted) logger.warn("[marketplace] could not load the official market", error);
    throw error;
  }
  return market === null ? null : normalizeMarketplaceCatalog(market.index, market.url);
}
