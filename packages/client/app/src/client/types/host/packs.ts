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
 * 应用自带的是 `builtin`，从界面装的是 `manual-<随机>`。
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
 * `local`、`git`、`url`；旧版自己装的内置能力包是 `builtin`。
 */
sourceType: string, 
/**
 * 本地路径、`<地址>[#<ref>][//<子目录>]` 或跳转后的最终地址。
 */
source?: string, };

/**
 * 一种语言的显示名、简介与标签（清单顶层的 `locales`，官方能力包的写法）。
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
 * 官方能力包市场：索引，以及它的地址（索引直接内联在服务端的配置里时没有）。
 */
export type PackOfficialMarket = { index: JsonValue, url?: string, };

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;
