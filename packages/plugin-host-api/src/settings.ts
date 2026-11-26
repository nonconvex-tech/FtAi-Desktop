/**
 * 插件自己的配置文档（同 0.12 的 `ctx.settings`）。每个插件一份，存在它的数据目录里；加载时读出来，按插件的 `Config` 校验后作为
 * `apply` 的第二个参数。`ns` 就是插件的包名，只能是插件自己：`describe()` 只给自己，写别的 `ns` 报错。
 *
 * 改了配置时默认重新加载这个插件（撤销再激活，拿到新配置）；`configure({ auto: false })` 之后不重新加载，由插件听
 * `settings/document-updated` 自己处理。
 * @module
 */
import type { Fiber } from 'cordis'

/** 一个密钥字段的位置：`Config` 的 JSON Schema 里写了 `writeOnly: true` 的字段（zod 写 `.meta({ writeOnly: true })`）。 */
export interface RedactedSecret {
  readonly path: readonly string[]
  /** 这个字段现在有没有值。 */
  readonly set: boolean
}

/** 插件配置的一份视图（同 0.12）。 */
export interface SettingsDescriptor {
  /** 插件的包名。 */
  readonly ns: string
  /** 同 `configure` 的 `auto`：改了配置时是否重新加载。 */
  readonly autoGenerate: boolean
  /** `Config` 的 JSON Schema；它给不出时没有。 */
  readonly schema?: unknown
  /** 文档与宿主给的配置合起来、按 `Config` 校验后的值。`redactSecrets` 时去掉密钥字段；`Config` 给不出 JSON Schema 时不知道哪些是密钥，一律不给。 */
  readonly value?: unknown
  /** 这份配置的版本：写的时候带上，配置变过就报 `SETTINGS_CONFLICT`。进程重启后从 0 算起。 */
  readonly revision: number
  /** 宿主给的配置（第三方插件没有），带默认值。 */
  readonly base?: unknown
  /** 文档的内容，没有文档时没有。 */
  readonly user?: unknown
  readonly applies: 'live'
  /** `redactSecrets` 时有：每个密钥字段的位置与有没有值。 */
  readonly secrets?: readonly RedactedSecret[]
}

export interface SettingsDescribeOptions {
  /** 去掉密钥字段：视图要离开插件进程（交给界面）时用。 */
  readonly redactSecrets?: boolean
}

/** 按路径改一处：`set` 写值，缺的对象补上；`unset` 去掉，数组里的元素连位置一起去掉。空路径是文档的根。 */
export type SettingsPathOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

/** 写的时候带的版本过期了（同 0.12）。 */
export class SettingsConflictError extends Error {
  readonly code = 'SETTINGS_CONFLICT'

  constructor(ns: string, readonly expected: number, readonly actual: number) {
    super(`settings namespace "${ns}" changed since it was read (expected revision ${String(expected)}, now ${String(actual)})`)
    this.name = 'SettingsConflictError'
  }
}

/** 同 0.12 的 `ctx.settings`。`ns` 只能是调用方插件自己。 */
export interface SettingsService {
  /** 文档内容不合法时抛错。声明了 `Config` 的插件是一项，没声明的是空的。 */
  describe(options?: SettingsDescribeOptions): SettingsDescriptor[]
  /** 按 `Config` 校验后写进文档，不合法时不写。下面三个写法相同：`patch` 合并进去；`section` 换掉整份；`ops` 按路径改。 */
  update(ns: string, patch: object, expectedRevision?: number): Promise<void>
  replace(ns: string, section: object, expectedRevision?: number): Promise<void>
  mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void>
  /**
   * 改了配置时怎么办：`auto`（默认 true）重新加载这个插件；false 时不重新加载，插件听 `settings/document-updated`，读 `describe()` 自己处理。
   * 随 `owner`（默认调用方的 fiber，要属于这个插件）撤销；一个插件只能有一份，重复时抛错。
   */
  configure(presentation: { readonly auto?: boolean }, owner?: Fiber): () => void
  /** 总是 true：文档在插件自己的数据目录里。 */
  readonly writable: boolean
  /** 文档的路径，可能还不存在。 */
  readonly documentPath: string
  /** 文档不存在时建一份空的，给出路径。 */
  prepareDocument(): Promise<string>
}

declare module 'cordis' {
  interface Context {
    settings: SettingsService
  }

  interface Events {
    /** 这个插件的配置变了（经 `ctx.settings` 写的，或 `describe()` 发现文档被改过）。只发给这个插件自己。 */
    'settings/document-updated'(ns: string, revision: number): void
  }
}
