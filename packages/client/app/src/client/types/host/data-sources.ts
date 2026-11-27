// 由 Rust 宿主 ftai-plugin-data-sources 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-data-sources --test typescript

/**
 * 已安装包的摘要。
 */
export type DataSourceSummary = { id: string, version: string, protocolVersion: number, 
/**
 * 当前客户端能否解析该包；false 时界面提示升级，且不解析 catalog。
 */
supported: boolean, 
/**
 * 按 manifest 里的顺序输出（界面在首选语言都没有时取第一个）。
 */
locales: { [key in string]: DataSourceLocale }, auth: DataSourceAuthDeclaration, visibility: SummaryVisibility, 
/**
 * 一级分类概要；不受支持的包恒为空。
 */
categories: Array<DataSourceCategorySummary>, 
/**
 * 顶层直接挂的叶子条目数（不属于任何一级分类，仅整源勾选可见）。
 */
topLevelItemCount: number, totalItemCount: number, };

export type DataSourceCategorySummary = { id: string, title: string, description?: string, itemCount: number, };

/**
 * manifest `auth` 的界面视图。未知形态（含 headers 的字段名为空）归为 `unsupported`：静态内容照常可用，凭据配置需要新版本。
 */
export type DataSourceAuthDeclaration = { "type": "none" } | { "type": "bearerToken", optional: boolean, } | { "type": "headers", names: Array<string>, optional: boolean, } | { "type": "enterpriseSso", origin?: string, } | { "type": "unsupported" };

export type DataSourceLocale = { name: string, description: string, };

/**
 * 摘要里的可见范围：只有明确的 public（含缺省）才算公开，未知取值宁可少露、归并为 internal。
 */
export type SummaryVisibility = "public" | "internal";

/**
 * 一个已安装包的摘要与完整目录树。
 */
export type DataSourceCatalogView = { source: DataSourceSummary, catalog: DataSourceCatalog, };

export type DataSourceCatalog = { formatVersion: number, roots: Array<DataSourceCatalogNode>, };

/**
 * 目录树的节点（界面拿到的形状同 0.12）。
 */
export type DataSourceCatalogNode = { "kind": "category" } & DataSourceCategoryNode | { "kind": "item" } & DataSourceItemNode;

export type DataSourceCategoryNode = { id: string, title: string, description?: string, children: Array<DataSourceCatalogNode>, };

export type DataSourceItemNode = { id: string, title: string, description?: string, 
/**
 * 开放枚举，当前只定义 `interface`；未知值按通用文档条目处理。
 */
itemKind: string, 
/**
 * 打包时刻源侧声明的可用状态。
 */
available?: boolean, 
/**
 * 包内相对路径，指向 markdown 文档。
 */
docPath: string, requestSchemaPath?: string, responseSchemaPath?: string, };

/**
 * 设置页对一个源的启用状态：停用的源与分类不出现在数据菜单里，模型也看不到。没有记录时为启用。
 */
export type DataSourceEnablement = { enabled: boolean, disabledCategoryIds: Array<string>, };

/**
 * 一个源的凭据状态（经 remote 交给界面）：只有已配置的字段名（bearerToken 形态为 `token`，headers 形态为各 header 名）。
 */
export type DataSourceCredentialsStatus = { sourceId: string, configuredFields: Array<string>, };

/**
 * `ftaiDataSources.market` 的结果。
 */
export type DataSourceMarket = { sources: Array<DataSourceMarketEntry>, };

/**
 * 市场上的一个版本（服务端下发的样子，加上本机算出的 `compatible`）。
 */
export type DataSourceMarketVersion = { version: string, 
/**
 * 完整性哈希：安装时要求下载源上的包就是它。
 */
integrity: string, protocolVersion: number, 
/**
 * 能装这个版本的最低客户端版本。
 */
minAppVersion?: string, visibility: SummaryVisibility, 
/**
 * 名称与说明，取自这个版本的 manifest。
 */
locales: { [key in string]: DataSourceLocale }, 
/**
 * `enterpriseSso` 源要授权的服务地址（安装确认里列出）。
 */
ssoOrigin?: string, itemCount?: number, sizeBytes?: number, 
/**
 * 在 npm 的发布时间（RFC 3339）。
 */
publishedAt?: string, 
/**
 * 已撤回：只标注，不能再从市场安装。
 */
withdrawn: boolean, 
/**
 * 能装在本版本上。服务端不给，宿主算。
 */
compatible: boolean, };

/**
 * 市场上的一个源：服务端下发的信息，加上本机算出的状态。
 */
export type DataSourceMarketEntry = { 
/**
 * 源 id，按它对上已装的源。
 */
id: string, 
/**
 * npm 包名。
 */
package: string, 
/**
 * 可用与已撤回的版本，从新到旧。
 */
versions: Array<DataSourceMarketVersion>, 
/**
 * 管理端打开了预装：宿主自动安装并保持最新（preinstall.rs）。服务端只在打开时下发。
 */
preinstalled: boolean, 
/**
 * 以下由宿主算出。
 */
status: DataSourceMarketStatus, 
/**
 * 本机装着的版本；没装时为 null。
 */
installedVersion: string | null, 
/**
 * 安装或更新要装的版本：能装的最新可用版本；没有时为 null。
 */
targetVersion: string | null, 
/**
 * 本机装着的版本在市场上已撤回。
 */
installedWithdrawn: boolean, };

/**
 * 本机看这个源的状态。
 */
export type DataSourceMarketStatus = "notInstalled" | "installed" | "updateAvailable" | "incompatible";

/**
 * 会话勾选集里的一条：一个源（`categoryIds` 缺省），或源内若干一级分类。
 */
export type DataSourceSelection = { sourceId: string, categoryIds?: Array<string>, };

/**
 * FTShare 网关拒绝这次查询的原因，写进 `tool/result.meta.ftshareLimit` 给界面。
 */
export type FtshareLimitNotice = { kind: FtshareLimitKind, authMode: FtshareAuthMode, 
/**
 * HTTP 状态码（429 或 403）。
 */
status: number, 
/**
 * 网关 JSON 错误壳顶层的 `msg`（如 `anonymous_rate_limited`），截断到 64 字节。
 */
gatewayCode?: string, 
/**
 * `Retry-After` 响应头的秒数。
 */
retryAfterSeconds?: number, 
/**
 * `X-RateLimit-Limit` 响应头的限额次数。
 */
rateLimit?: number, };

/**
 * 这次 FTShare 查询实际用的鉴权来源：界面据此决定说明、引导与按钮，模型据此决定让用户做什么。
 */
export type FtshareAuthMode = "accountKey" | "manualKey" | "unauthenticatedSignedOut" | "unauthenticatedSignedIn";

/**
 * 网关拒绝的类型。
 */
export type FtshareLimitKind = "quotaLimit" | "burstRateLimit" | "routeNotAllowed";
