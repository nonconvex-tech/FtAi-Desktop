// 由 Rust 宿主 ftai-plugin-packs 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-packs --test typescript

/**
 * 一个已装的能力包（当前生效的版本）。
 */
export type PackEntry = { 
/**
 * `<名字>@<命名空间>`。
 */
id: string, name: string, 
/**
 * 应用自带的是 `builtin`，官方市场安装的是 `market`，手动安装的是 `manual-<随机>`。
 */
namespace: string, version: string, 
/**
 * 清单 `interface.displayName`，其次是顶层的 `displayName`，都没有时是名字。
 */
displayName: string, description?: string, developerName?: string, 
/**
 * 语言 → 显示名、简介与标签（清单顶层的 `locales`），按清单里的顺序。
 */
locales?: { [key in string]: PackLocale }, icon?: string, 
/**
 * 应用自带的：随应用更新，能关、不能卸载。
 */
builtin: boolean, enabled: boolean, error?: PackError, 
/**
 * 能力包的根目录（当前版本）。
 */
path: string, installedFrom?: PackInstallOrigin, apps: Array<PackApp>, hooks: Array<PackHook>, };

/**
 * 能力包声明的 App（`.app.json`，只列出：桌面端不调用）。
 */
export type PackApp = { name: string, id?: string, };

/**
 * 能力包声明的一个钩子事件（只列出：桌面端从未执行能力包的钩子）。
 */
export type PackHook = { event: string, matchers: Array<string>, types: Array<string>, commands: Array<string>, };

/**
 * 清单的问题：读不出来，或清单里的名字与安装目录不符。能列出、能卸载，不登记任何内容。
 */
export type PackError = { "code": "manifest-invalid" } | { "code": "name-mismatch", manifestName: string, };

/**
 * 安装来源的记录（`.ftai-install-source.json`，新旧版共用）。
 */
export type PackInstallOrigin = { 
/**
 * `local`、`git`、`url`、`market`；旧版自己装的内置能力包是 `builtin`。
 */
sourceType: string, 
/**
 * 本地路径、`<地址>[#<ref>][//<子目录>]`、跳转后的最终地址或市场来源摘要。
 */
source?: string, };

/**
 * 一种语言的显示名、简介与标签（清单顶层的 `locales` 及能力包市场条目均使用该结构）。
 */
export type PackLocale = { displayName?: string, description?: string, tags?: Array<string>, };

/**
 * `ftaiPacks.watch` 的推送：能力包装卸、升级或开关变了（连上时先推一次），界面重新读列表。
 */
export type PackEvent = { "type": "changed" };

/**
 * 安装来源：本地目录（就是能力包的根目录）、git 仓库（可指定仓库里的子目录）、zip 链接。
 */
export type PackInstallSource = { "type": "local", path: string, } | { "type": "git", url: string, ref?: string, subpath?: string, } | { "type": "url", url: string, };

export type PackInstallOptions = { conflictAction?: ConflictAction, 
/**
 * `updateExisting` 时要更新的能力包 id。
 */
target?: string, };

/**
 * 与已装的能力包同名时怎么办：另装一份（新的命名空间），或更新指定的那一个。
 */
export type ConflictAction = "installCopy" | "updateExisting";

/**
 * 安装的结果：装好了，或与已装的同名、等用户选「另装一份」还是「更新」（什么都没装）。
 */
export type PackInstallResult = { "pack": PackEntry } | { "conflict": PackConflict };

export type PackConflict = { candidates: Array<PackConflictCandidate>, };

/**
 * 同名冲突里的一个已装的能力包。
 */
export type PackConflictCandidate = { id: string, name: string, displayName: string, installedFrom?: PackInstallOrigin, };

/**
 * `ftaiPacks.market` 的返回结果。
 */
export type PackMarket = { categories: Array<PackMarketCategory>, packs: Array<PackMarketEntry>, };

/**
 * 市场分类（服务端下发，含中英双语名）。
 */
export type PackMarketCategory = { id: string, name: { [key in string]: string }, };

/**
 * 市场版本的能力预览。
 */
export type PackMarketCapabilities = { skills: number, mcpServers: number, apps: number, hooks: number, mcpServerNames?: Array<string>, 
/**
 * 该版本是否声明了任何 `stdio` 类型 MCP 服务器（预装硬约束校验用）。
 */
hasStdioMcp: boolean, };

/**
 * 市场版本的包体来源：支持 `npm`、`git` 与 `url`（HTTPS Zip）。
 */
export type PackMarketSource = { "type": "npm", package: string, integrity: string, } | { "type": "git", url: string, ref?: string, subpath?: string, } | { "type": "url", url: string, sha256?: string, };

/**
 * 市场上的一个能力包版本（服务端下发字段 + 宿主算出的 `compatible`）。
 */
export type PackMarketVersion = { version: string, source: PackMarketSource, 
/**
 * 能装这个版本的最低客户端版本。
 */
minAppVersion?: string, capabilities: PackMarketCapabilities, sizeBytes?: number, publishedAt?: string, 
/**
 * 已撤回：只标注，不能再从市场新装。
 */
withdrawn: boolean, 
/**
 * 当前客户端版本能否安装该版本（服务端不给，宿主算）。
 */
compatible: boolean, };

/**
 * 命中的本机已安装同名能力包的归属范围。
 */
export type InstalledPackScope = "market" | "manual" | "builtin";

/**
 * 市场上的一个能力包条目：服务端下发的展示元数据与版本列表，加上宿主算出的本机状态。
 */
export type PackMarketEntry = { name: string, locales: { [key in string]: PackLocale }, author?: string, category?: string, icon?: string, homepage?: string, 
/**
 * 管理端开启了预装（服务端未开启时可省略，默认 false）。
 */
preinstalled: boolean, 
/**
 * 管理端标记为精选（服务端未开启时可省略，默认 false）。
 */
featured: boolean, 
/**
 * 可用与已撤回的版本，宿主计算后会按 semver 从新到旧排序。
 */
versions: Array<PackMarketVersion>, status: PackMarketStatus, 
/**
 * 是否由官方市场托管（即本机装的是 `<name>@market`）。
 */
managedByMarket: boolean, 
/**
 * 命中的本机能力包 id（`<name>@market`、`<name>@builtin` 或 `<name>@manual-*`）。
 */
installedId: string | null, 
/**
 * 命中的本机能力包归属范围。
 */
installedScope: InstalledPackScope | null, 
/**
 * 命中的本机能力包版本。
 */
installedVersion: string | null, 
/**
 * 安装或更新将要安装的目标版本（最新兼容可用版本）；无可用版本时为 null。
 */
targetVersion: string | null, 
/**
 * 已由市场安装的版本在市场目录中是否已撤回。
 */
installedWithdrawn: boolean, };

/**
 * 本机看这个市场能力包的状态。
 */
export type PackMarketStatus = "notInstalled" | "installed" | "updateAvailable" | "incompatible";
