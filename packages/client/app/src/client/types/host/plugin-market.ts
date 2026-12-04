// 由 Rust 宿主 ftai-plugin-host 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-host --test typescript

/**
 * 中英两份文案，键是界面的语言 id。
 */
export type MarketLocalized = { "zh-CN": string, "en-US": string, };

/**
 * 分类。
 */
export type MarketCategory = { id: string, name: MarketLocalized, };

/**
 * 市场上的一个版本（服务端下发的样子，加上本机算出的 `compatible`）。
 */
export type MarketVersion = { version: string, 
/**
 * 完整性哈希：从市场安装时要求源上的这个版本就是它。
 */
integrity: string, 
/**
 * 插件要求的契约版本范围（`^X.Y.Z`）。
 */
contract: string, 
/**
 * 界面一半引用的应用共享行。
 */
clientExternal: Array<string>, 
/**
 * 有插件后端（会改 Agent 行为）。
 */
host: boolean, 
/**
 * 有插件前端（加界面）。
 */
client: boolean, 
/**
 * 在 npm 的发布时间（RFC 3339）。
 */
publishedAt: string | null, releaseNotes: MarketLocalized | null, 
/**
 * 已撤回：只标注，不能再从市场安装。
 */
withdrawn: boolean, 
/**
 * 这个版本有 README，`tsPlugins.marketReadme` 取得到。
 */
hasReadme: boolean, 
/**
 * 这个版本在 package.json 里写的 `ftai.capabilities`（原样的字符串，服务端加版本时读下的快照）；没写时为 None。要不要
 * 声明看契约下限（2.3.0 起），由界面按 `contract` 判断（docs/plugins/capabilities.md）。
 */
capabilities: Array<string> | null, 
/**
 * 这个版本能装在本版本上：没撤回、契约满足、界面一半引用的行都由本产品组合提供。服务端不给，宿主算。
 */
compatible: boolean, };

/**
 * 本机看这个插件的状态。
 */
export type MarketStatus = "notInstalled" | "installed" | "updateAvailable" | "incompatible";

/**
 * 插件的来源，由市场管理员标注。
 */
export type MarketOrigin = "official" | "community";

/**
 * 市场上的一个插件：服务端下发的信息，加上本机算出的状态。
 */
export type MarketPlugin = { 
/**
 * npm 包名，按它对上已装的插件。
 */
package: string, name: MarketLocalized, summary: MarketLocalized, icon: string | null, category: string | null, tags: Array<string>, 
/**
 * 精选排序，小的在前；不精选时为 null。
 */
featured: number | null, 
/**
 * 只对内部账号开放。
 */
internalOnly: boolean, author: string | null, homepage: string | null, 
/**
 * package.json 里的仓库。
 */
repository: string | null, 
/**
 * 来源；没标时为 null，界面不标来源，仓库照旧显示 `repository`。
 */
origin: MarketOrigin | null, 
/**
 * 社区插件的原版仓库。
 */
upstreamRepository: string | null, 
/**
 * 社区插件的 Fork 仓库；没有 Fork 时为 null。
 */
forkRepository: string | null, 
/**
 * 可用与已撤回的版本，从新到旧。
 */
versions: Array<MarketVersion>, 
/**
 * 以下由宿主算出。
 */
status: MarketStatus, 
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
 * `tsPlugins.market` 的结果。
 */
export type PluginMarket = { categories: Array<MarketCategory>, plugins: Array<MarketPlugin>, };

/**
 * 插件下载源。
 */
export type PluginRegistry = "npmmirror" | "npmjs";

/**
 * `tsPlugins.inspect`：按包名安装之前向源取的发布信息，商店外的插件在安装确认与检查更新里用（docs/plugins/capabilities.md
 * 「按包名安装的强提示」）。取不到的项没有。
 */
export type PublishedPlugin = { name: string, 
/**
 * 要看的精确版本；只写了包名、范围或标签、或源上没有该版本时没有，下面版本才有的几项也没有。
 */
version: string | null, 
/**
 * 源上这个包的 `dist-tags.latest` 最新版本号。
 */
latestVersion: string | null, 
/**
 * 发布这个版本的 npm 账号；没有版本时是包的第一个维护者。
 */
publisher: string | null, 
/**
 * 这个版本在 npm 的发布时间（RFC 3339）。
 */
publishedAt: string | null, 
/**
 * 这个版本的 `ftai.contract` 与原样的 `ftai.capabilities`。
 */
contract: string | null, capabilities: Array<string> | null, };

/**
 * 批量安装里没装上的一项：错误码与说明同 `tsPlugins.install` 的失败，`details` 里的结构化字段摊开。
 */
export type BatchInstallFailure = { name: string, code: string, 
/**
 * 给日志看的说明，不翻译。
 */
message: string, 
/**
 * 被拒的包，或造成失败的已装插件/版本（同 `details.packages`）。
 */
packages: Array<string>, 
/**
 * `plugin_client_unavailable` 时组合不提供的行（同 `details.rows`）。
 */
rows: Array<string>, 
/**
 * `version_not_found` 时当前源上的最新版本（同 `details.latest`）。
 */
latest?: string | null, };

/**
 * `tsPlugins.installBatch` 的结果：装上的与没装上的，各按请求的顺序。
 */
export type BatchInstallResult = { succeeded: Array<string>, failed: Array<BatchInstallFailure>, };
