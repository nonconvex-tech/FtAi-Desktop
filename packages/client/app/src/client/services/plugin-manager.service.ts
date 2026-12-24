import type { PluginMarket, PluginRegistry, PublishedPlugin } from "@/types/host/plugin-market"
import type { PluginStorage } from "@/types/host/plugin-storage"

export type { MarketCategory, MarketLocalized, MarketOrigin, MarketPlugin, MarketStatus, MarketVersion, PluginMarket, PluginRegistry, PublishedPlugin } from "@/types/host/plugin-market"
export type { PluginStorage, PluginStorageOwner } from "@/types/host/plugin-storage"

/**
 * 插件（npm 包，可带界面一半与宿主一半）的管理：列出、安装、启用、停用、卸载第三方插件，开关一方功能插件；插件市场的目录
 * 与插件下载源。与「能力包」（plugin.service.ts）是两个概念。
 *
 * 实现是 Rust 宿主的插件管理（rust/plugin-manager.rust.ts）：装卸之后宿主换一个插件进程，开关在同一个进程里当场生效，
 * 都不用重启宿主，两半一起出现、撤销。
 */

/** 一个第三方插件。随应用分发的插件不列出。 */
export interface ManagedPlugin {
  name: string
  /** 包里 `locale/*.json` 的名称，按小写语言 id；包里没有时为 null（显示包名）。 */
  title: Readonly<Record<string, string>> | null
  version: string | null
  /** 包里 `locale/*.json` 的说明，按小写语言 id；包里没有时为 null。 */
  description: Readonly<Record<string, string>> | null
  /** 包里 `locale/*.json` 的 `meta.data`：插件说明自己的数据是什么，卸载确认里用；包里没有时为 null（用通用说法）。 */
  dataLabel: Readonly<Record<string, string>> | null
  enabled: boolean
  /** 宿主报告的加载失败（错误码，如依赖了 SDK 不提供的服务）；没有问题时为 null。 */
  problem: string | null
  /** `service_unavailable` 时缺的服务名（不带 `ctx.`）。 */
  missingService?: string
  /** 其余加载失败时诊断的第一行：插件抛出的原文，技术文本，不翻译，最多 200 字。 */
  problemDetail?: string
  /** 插件契约核对不过，宿主整包不加载：非 FtAi 插件、契约版本不满足、应用不提供其客户端所需的行，或与随应用分发的插件同名。 */
  contractIssue: "unsupported" | "incompatible" | "clientUnavailable" | "reservedName" | null
  /** clientUnavailable 时缺少的应用行；只用于提示，不从诊断 message 解析。 */
  rows?: readonly string[]
  /**
   * 插件声明的能力（`ftai.capabilities`，docs/plugins/capabilities.md）；契约早于 2.3.0、不用声明的为 null（详情页标
   * 「未声明能力」）。再核对没通过的插件没有这一项，也为 null。
   */
  capabilities: readonly string[] | null
  /** 开发中的插件（Agent 在对话里安装，docs/plugins/develop.md）：没有开关，不要了就卸载。 */
  dev?: boolean
}

/**
 * - `notAllowed`：来源或白名单不允许，`detail` 是被拒的包；
 * - `unsupportedPlugin`：不是为 FtAi 开发的插件（package.json 没有 `ftai.host` 或 `ftai.client`），`detail` 是被拒的包；
 * - `incompatiblePlugin`：插件要求的契约版本本版本不满足，`detail` 是被拒的包；
 * - `clientUnavailable`：应用不提供插件客户端所需的行，`detail` 是被拒的包，`rows` 是缺少的应用行；
 * - `installedUnavailable`：已装的插件在源里查不到，新的安装过不了供应链核对，`detail` 是造成它的插件；
 * - `reservedName`：包名与随应用分发的插件相同，装上会拿到一方身份，`detail` 是被拒的包；
 * - `integrityMismatch`：从市场安装时源上这个版本不是市场审核过的那个包文件，`detail` 是「包名@版本」；
 * - `marketUnavailable`：取不到插件市场的目录（没联网、服务端出错或账号服务不在）；
 * - `readmeUnavailable`：取不到市场上某个版本的 README（没联网、服务端出错、账号服务不在，或这个账号看不到它）；
 * - `filesInUse`：删除已卸载插件留下的数据时有文件正被别的程序占用（多见于 Windows），`detail` 是包名；
 * - `capabilitiesInvalid`：契约 2.3.0 起的插件 `ftai.capabilities` 写错了（不是字符串的列表、有本版本不认识的能力名），`detail` 是被拒的包与原因；
 * - `packageNotFound`：要安装的包在当前插件源里不存在（404），`detail` 是包名；
 * - `versionNotFound`：要安装的版本在当前插件源里不存在，`detail` 是「包名@版本」，`latest` 是当前源最新版本（若有）；
 * - `dependencyUnavailable`：插件自身的传递依赖缺失、版本无匹配或 peer 依赖冲突，`detail` 是缺失依赖（若有）；
 * - `releaseCooldown`：版本或依赖发布未满冷却期，被供应链策略拦截，`detail` 是受阻包列表（若有）；
 * - `buildScriptBlocked`：插件或依赖包含被禁止的安装脚本，或原生构建脚本执行失败；
 * - `registryUnreachable`：连不上插件源（网络错误、超时或 5xx）；
 * - `registryAuthRequired`：插件源拒绝访问（401/403，如私有包未授权），`detail` 是包名（若有）；
 * - `tarballCorrupted`：下载的插件包文件校验失败或解压损坏；
 * - `diskFull`：本机磁盘空间不足；
 * - `installFilesInUse`：插件目录文件正被占用或没有写权限；
 * - `inspectFailed`：按包名安装之前取不到源上的发布信息（元数据过大、解析失败等），`detail` 是原始诊断；
 * - `operationFailed`：宿主或包管理器其余未归类报错，`detail` 是脱敏后的摘要（技术文本，不翻译）。
 */
export type PluginManagerErrorCode =
  | "notAllowed"
  | "unsupportedPlugin"
  | "incompatiblePlugin"
  | "clientUnavailable"
  | "installedUnavailable"
  | "reservedName"
  | "integrityMismatch"
  | "marketUnavailable"
  | "readmeUnavailable"
  | "filesInUse"
  | "capabilitiesInvalid"
  | "packageNotFound"
  | "versionNotFound"
  | "dependencyUnavailable"
  | "releaseCooldown"
  | "buildScriptBlocked"
  | "registryUnreachable"
  | "registryAuthRequired"
  | "tarballCorrupted"
  | "diskFull"
  | "installFilesInUse"
  | "inspectFailed"
  | "operationFailed"

/** 插件管理错误的附带结构化信息（供界面展示最新版本号或可折叠的技术详情）。 */
export interface PluginManagerErrorMeta {
  /** `versionNotFound` 时当前插件源上的最新可用版本。 */
  latest?: string
  /** 供错误弹窗「查看技术详情」折叠区展示与复制的原始诊断（已由宿主脱敏）。 */
  rawDetail?: string
}

export class PluginManagerError extends Error {
  readonly latest?: string
  readonly rawDetail?: string
  constructor(
    readonly code: PluginManagerErrorCode,
    readonly detail = "",
    readonly rows: readonly string[] = [],
    meta?: PluginManagerErrorMeta,
  ) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = "PluginManagerError"
    this.latest = meta?.latest
    this.rawDetail = meta?.rawDetail
  }
}

/** 从插件市场安装的一项：精确的版本与市场记下的完整性哈希（同 `installFromMarket`）。 */
export interface MarketInstallTarget {
  name: string
  version: string
  integrity: string
}

/** 批量安装的结论：装上的与没装上的（各带同单个安装的错误），各按请求的顺序。 */
export interface BatchInstallOutcome {
  succeeded: readonly string[]
  failed: readonly { name: string; error: PluginManagerError }[]
}

/**
 * 设置「功能与插件」页里的一方功能插件：随应用分发的插件里，包中带 `locale/*.json` 显示信息的那些。
 * 只做基础设施的一方插件不带显示信息，不在页里出现，用户也不能关。
 */
export interface FeaturePlugin {
  /** 包名，也是它注册功能时的插件名；开关按它。 */
  name: string
  /** 名称与说明，按小写语言 id（如 `zh-cn`），`en` 必有。 */
  title: Readonly<Record<string, string>>
  description: Readonly<Record<string, string>> | null
  /** 打开前要用户确认的几条说明（包里的 `meta.enableNotice`），按小写语言 id；没有时打开不弹确认。 */
  enableNotice?: Readonly<Record<string, readonly string[]>> | null
  /** 停用确认框的正文（包里的 `meta.disableNotice`），按小写语言 id；有它时停用是红色按钮并先确认，没有时是开关。 */
  disableNotice?: Readonly<Record<string, string>> | null
  enabled: boolean
}

/** 失败一律抛带稳定错误码的 `PluginManagerError`，由界面翻译。 */
export interface PluginManagerService {
  listPlugins(): Promise<ManagedPlugin[]>
  /** 从插件源安装或换版本，装好即启用（之前停用过的保持停用）；`spec` 为「包名」或「包名@版本」。 */
  installPlugin(spec: string): Promise<void>
  /** 从插件市场安装或更新：精确的版本，源上这个版本的完整性哈希必须是市场记下的 `integrity`。 */
  installFromMarket(name: string, version: string, integrity: string): Promise<void>
  /**
   * 从插件市场批量安装或更新（「全部更新」），每项同 `installFromMarket`：宿主先整批一起装，整批不成时逐个再装，一项失败
   * 不连累其余的；有装上的才换一次插件进程。各项的成败在结论里，宿主本身出错（如断连、换插件进程失败）时才抛出。
   */
  installBatchFromMarket(items: readonly MarketInstallTarget[]): Promise<BatchInstallOutcome>
  /** 插件市场的目录与本机状态；宿主缓存 5 分钟，`refresh` 时重取。 */
  market(refresh?: boolean): Promise<PluginMarket>
  /** 市场上一个版本的 README（服务端处理过相对路径）；取不到时抛 `readmeUnavailable`。 */
  marketReadme(name: string, version: string): Promise<string>
  /**
   * 按包名安装之前向源取一次发布信息（发布者、发布时间、声明的能力），商店外的插件在安装确认里列出。`version` 只给精确版本；
   * 取不到时抛 `inspectFailed`。
   */
  inspect(name: string, version?: string): Promise<PublishedPlugin>
  /** 本机装着的插件包里的 README（不改写相对路径）；没有时为 null。 */
  installedReadme(name: string): Promise<string | null>
  /** 插件下载源。 */
  registry(): Promise<PluginRegistry>
  /** 换插件下载源，返回换后的选择；之后的安装就用它。 */
  setRegistry(registry: PluginRegistry): Promise<PluginRegistry>
  setPluginEnabled(name: string, enabled: boolean): Promise<void>
  /**
   * 卸载：宿主先停用它、等它收尾，再删包，最后删掉它的缓存；`removeData` 时连数据一起删。`leftBehind` 为真表示有目录正被
   * 占用、没能删掉，原样留在磁盘上，可以稍后在「存储空间」里删。
   */
  removePlugin(name: string, options?: { removeData?: boolean }): Promise<{ leftBehind: boolean }>
  /** 插件在本机的缓存与数据：给了 `name` 只算它（没有目录时也给一项，都是 0），不给时列出磁盘上有目录的全部插件。目录大时要几秒。 */
  pluginStorage(name?: string): Promise<PluginStorage[]>
  /** 删掉一个已卸载插件留下的缓存与数据，删后不能恢复。 */
  removePluginData(name: string): Promise<void>
  listFeaturePlugins(): Promise<FeaturePlugin[]>
  /**
   * 开关一个一方功能，当场生效：插件常驻，关着时只停它的工作部分，入口、功能页与
   * 设置照常。
   */
  setFeaturePluginEnabled(name: string, enabled: boolean): Promise<void>
  /**
   * 插件列表该重读时调用 `handler`：开关有变化（含命令行、插件自己的入口改的），或插件清单换了（装卸，含 Agent 在对话里装卸的
   * 开发插件、隔离）。订阅开始时先调一次。返回取消订阅。
   */
  onListChanged(handler: () => void): () => void
}
