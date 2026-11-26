import type {
  DataSourceAuthDeclaration,
  DataSourceCatalogView,
  DataSourceEnablement,
  DataSourceLocale,
  DataSourceMarket,
  DataSourceSummary,
} from "@/types/host/data-sources";
import { translate } from "@/i18n";
import { ftaiDataSources } from "./rust/data-sources.rust";
import { RustHostError } from "./rust/rust-client";

/**
 * 数据源：包、启用状态与凭据都在 Rust 宿主的核心插件 data-sources。包落在 `$FTAI_HOME/data-sources/`，
 * 宿主读同一目录给模型；这里经宿主协议读写，并提供凭据字段、展示名等纯界面判定。
 */

export type {
  DataSourceAuthDeclaration,
  DataSourceCatalog,
  DataSourceCatalogNode,
  DataSourceCategoryNode,
  DataSourceCategorySummary,
  DataSourceEnablement,
  DataSourceItemNode,
  DataSourceLocale,
  DataSourceMarket,
  DataSourceMarketEntry,
  DataSourceMarketStatus,
  DataSourceMarketVersion,
  DataSourceSummary,
} from "@/types/host/data-sources";

export type DataSourceVisibility = DataSourceSummary["visibility"];

export function credentialsOptional(auth: DataSourceAuthDeclaration): boolean {
  return auth.type === "none" || (auth.type === "headers" && auth.optional) || (auth.type === "bearerToken" && auth.optional);
}

/** 该 auth 形态是否需要在本机凭据存储里保存用户填写的值（含需要升级才能配置的未知形态） */
export function storesLocalCredentials(auth: DataSourceAuthDeclaration): boolean {
  return auth.type !== "none" && auth.type !== "enterpriseSso";
}

/** 宿主错误码 → 文案键；未知错误（含宿主不可用）原样抛出。 */
const DATA_SOURCE_ERROR_KEYS: Record<string, string> = {
  "ftai-data-sources/not-found": "dataSources.errors.notFound",
  "ftai-data-sources/manifest-invalid": "dataSources.errors.packageInvalid",
  "ftai-data-sources/catalog-invalid": "dataSources.errors.packageInvalid",
  "ftai-data-sources/package-invalid": "dataSources.errors.packageInvalid",
  "ftai-data-sources/unsupported-protocol": "dataSources.errors.unsupportedProtocol",
  "ftai-data-sources/invalid-argument": "dataSources.errors.invalidArgument",
  "ftai-data-sources/download-failed": "dataSources.errors.downloadFailed",
  "ftai-data-sources/integrity-mismatch": "dataSources.errors.integrityMismatch",
  "ftai-data-sources/market-unavailable": "dataSources.errors.marketUnavailable",
  "ftai-data-sources/not-in-market": "dataSources.errors.notInMarket",
  "ftai-data-sources/credentials-store-failed": "dataSources.errors.credentialsStoreFailed",
};

/** 宿主拒绝的请求：`code` 是宿主的稳定错误码，`message` 是技术说明（日志用）。 */
export class DataSourceRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "DataSourceRequestError";
  }
}

/** bearerToken 形态的凭据字段名（同宿主插件的 `BEARER_TOKEN_FIELD`） */
export const BEARER_TOKEN_FIELD = "token";

/** 按 auth 声明得到用户需要填写的字段名；`unsupported` 返回 null */
export function credentialFieldsOf(auth: DataSourceAuthDeclaration): string[] | null {
  switch (auth.type) {
    case "none":
    case "enterpriseSso":
      return [];
    case "bearerToken":
      return [BEARER_TOKEN_FIELD];
    case "headers":
      return auth.names;
    case "unsupported":
      return null;
  }
}

/**
 * 宿主的失败：认识的错误码翻成文案（插值参数在 `details` 里），原始码留在 `cause` 上；其余（`internal`、连接断开等）抛
 * {@link DataSourceRequestError}。
 */
function fail(code: string, message: string, details: unknown): never {
  const key = DATA_SOURCE_ERROR_KEYS[code];
  if (!key) throw new DataSourceRequestError(code, message);
  const error = new Error(translate(key, details as Record<string, unknown> | undefined));
  (error as Error & { cause?: unknown }).cause = code;
  throw error;
}

/** 宿主的调用：失败（`RustHostError`）按 {@link fail} 翻译，其余（如中止）原样抛。 */
export async function rescueDataSourceResult<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (!(error instanceof RustHostError)) throw error;
    fail(error.code, error.message, error.details);
  }
}

/**
 * 按语言解析数据源展示名与说明：当前语言 → zh-CN → en-US → 任意 → id 兜底。
 * locale 由调用方传入（而不是内部读取全局），使组件的 computed 能对语言切换保持响应。
 */
export function resolveDataSourceDisplay(
  locales: Partial<Record<string, DataSourceLocale>>,
  sourceId: string,
  locale: string,
): DataSourceLocale {
  return (
    locales[locale] ??
    locales["zh-CN"] ??
    locales["en-US"] ??
    Object.values(locales)[0] ?? { name: sourceId, description: "" }
  );
}

export async function listDataSources(): Promise<DataSourceSummary[]> {
  return rescueDataSourceResult(ftaiDataSources.list());
}

export async function getDataSourceCatalog(sourceId: string): Promise<DataSourceCatalogView> {
  return rescueDataSourceResult(ftaiDataSources.catalog(sourceId));
}

/**
 * 本机的数据源有变化时回调（界面的装卸、宿主后台的预装与自动更新都算）；订阅时先回调一次，断线重连后也会，调用方据此重读。
 * 返回取消订阅的函数。
 */
export function onDataSourcesChanged(handler: () => void): () => void {
  return ftaiDataSources.watch(handler);
}

/** 市场目录与每个源在本机的状态（宿主缓存 5 分钟，`refresh` 时重取）。 */
export async function getDataSourceMarket(refresh: boolean): Promise<DataSourceMarket> {
  return rescueDataSourceResult(ftaiDataSources.market(refresh));
}

/**
 * 从市场安装或更新一个数据源：宿主装市场目录里它能装的最新可用版本，从 npm 下载源下载（120 秒上限）、核对完整性哈希并原子替换。
 */
export async function installDataSource(sourceId: string): Promise<DataSourceSummary> {
  return rescueDataSourceResult(ftaiDataSources.installPackage(sourceId));
}

/** 卸载已安装的数据源：宿主先清掉它的凭据，再删本地包目录（可随时从市场重装）。 */
export async function uninstallDataSource(sourceId: string): Promise<void> {
  return rescueDataSourceResult(ftaiDataSources.uninstallPackage(sourceId));
}

/** 设置页的启用状态（源与一级分类）；没有记录的源按启用。 */
export async function getDataSourceEnablement(): Promise<Record<string, DataSourceEnablement>> {
  return rescueDataSourceResult(ftaiDataSources.enablementMap());
}

export async function setDataSourceEnabled(sourceId: string, enabled: boolean): Promise<Record<string, DataSourceEnablement>> {
  return rescueDataSourceResult(ftaiDataSources.setSourceEnabled(sourceId, enabled));
}

export async function setDataSourceCategoryEnabled(
  sourceId: string,
  categoryId: string,
  enabled: boolean,
): Promise<Record<string, DataSourceEnablement>> {
  return rescueDataSourceResult(ftaiDataSources.setCategoryEnabled(sourceId, categoryId, enabled));
}
