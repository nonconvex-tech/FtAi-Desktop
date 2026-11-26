/**
 * 插件自己的结构化数据（同 0.12 的 `ctx.storageDomain` 与 `defineDomain`）。实现在插件进程里，经 `ctx.storageDomain.open(spec)`
 * 或 `ctx.storage.domain.open(spec)` 使用：读同步取内存；写排进这个域的写链，落盘成功才改内存，再通知这个插件自己的
 * `domain/changed` 监听者。
 *
 * 每个插件一份数据目录，同名的域互不相干，碰不到核心的域。句柄绑在打开它的插件上：插件撤销时等写链落盘再关。
 * @module
 */

/** 域名与表名的写法：可以直接作文件名。 */
export const UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/

export type StorageErrorCode = 'version-mismatch' | 'malformed-medium' | 'closed'

/** 落盘一层的错误（同 0.12 的 `StorageError`）；`code` 是稳定的，`message` 只给人看。 */
export class StorageError extends Error {
  override readonly name = 'StorageError'

  constructor(readonly code: StorageErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

export type DomainErrorCode = 'already-open' | 'invalid-record' | 'missing-key' | 'closed'

/** 校验不过的记录的位置：全局槽的 `table`、`key` 是空串。 */
export interface InvalidRecordDetail {
  readonly table: string
  readonly key: string
}

export interface DomainErrorOptions extends ErrorOptions {
  /** `code` 是 `invalid-record` 时有。 */
  readonly detail?: InvalidRecordDetail
}

/** 域一层的错误（同 0.12 的 `DomainError`）；落盘的错误是 {@link StorageError}，不再包一层。 */
export class DomainError extends Error {
  override readonly name = 'DomainError'
  readonly detail?: InvalidRecordDetail

  constructor(readonly code: DomainErrorCode, message: string, options?: DomainErrorOptions) {
    super(message, options)
    if (options?.detail !== undefined) this.detail = options.detail
  }
}

/** 记录的 schema，同 0.12 写 zod 的：SDK 不依赖 zod，形状对上（`parse`、`safeParse`）就行。 */
export interface RecordSchema<T> {
  parse(value: unknown): T
  safeParse(value: unknown): { readonly success: boolean }
}

/** 全局槽：schema 与第一次写之前的值（读到初始值时不落盘）。 */
export interface DomainGlobalSpec<G> {
  readonly schema: RecordSchema<G>
  readonly initial: G
}

/** 一张表。`K` 只用来推类型（常是品牌字符串），盘上的键就是字符串。 */
export interface DomainTableSpec<K extends string = string, V = unknown> {
  readonly valueSchema: RecordSchema<V>
  readonly __key?: K
}

/** 一个域的声明（同 0.12）：名字、版本与记录的结构。 */
export interface DomainSpec {
  /** 同时是文件名，要符合 {@link UNIT_NAME_RE}。只在这个插件自己的目录里生效。 */
  readonly name: string
  readonly version: number
  /** `single`（默认）整个域一个文件；`per-record` 每条记录一个文件，记录大或可以丢时用。 */
  readonly layout?: 'single' | 'per-record'
  /** `per-record` 还认的旧版本：声明的 schema 要能读它们。写入一律盖当前版本。 */
  readonly compatibleVersions?: readonly number[]
  /** 打开时记录校验不过怎么办：默认整个打开失败（`invalid-record`）；`backup-and-skip` 把这条记录的文件挪开、记日志，当它不存在（只有 `per-record` 有单独的文件可挪）。 */
  readonly invalidRecords?: 'backup-and-skip'
  readonly global?: DomainGlobalSpec<unknown>
  readonly tables: Record<string, DomainTableSpec>
}

export type TableKeyOf<S extends DomainSpec, N extends keyof S['tables']> = S['tables'][N] extends DomainTableSpec<infer K> ? K : never
export type TableValueOf<S extends DomainSpec, N extends keyof S['tables']> = S['tables'][N] extends DomainTableSpec<string, infer V> ? V : never
export type GlobalValueOf<S extends DomainSpec> = S['global'] extends DomainGlobalSpec<infer G> ? G : never

/** 声明一张表（同 0.12）。 */
export function domainTable<K extends string, V>(schema: RecordSchema<V>): DomainTableSpec<K, V> {
  return { valueSchema: schema }
}

/** 钉住声明的类型并当场校验（同 0.12）：写错的名字、版本与接受 null 的全局槽在插件加载时就抛错，不碰盘。 */
export function defineDomain<S extends DomainSpec>(spec: S): S {
  if (!UNIT_NAME_RE.test(spec.name)) throw new Error(`domain name '${spec.name}' must match ${String(UNIT_NAME_RE)}`)
  if (!Number.isInteger(spec.version) || spec.version < 0) throw new Error(`domain '${spec.name}' version must be a non-negative integer, got ${String(spec.version)}`)
  for (const compatible of spec.compatibleVersions ?? []) {
    if (!Number.isInteger(compatible) || compatible < 0 || compatible >= spec.version) {
      throw new Error(`domain '${spec.name}' compatibleVersions entries must be non-negative integers below version ${String(spec.version)}, got ${String(compatible)}`)
    }
  }
  const layout: string | undefined = spec.layout
  if (layout !== undefined && layout !== 'single' && layout !== 'per-record') throw new Error(`domain '${spec.name}' layout must be 'single' or 'per-record', got ${layout}`)
  const policy: string | undefined = spec.invalidRecords
  if (policy !== undefined && policy !== 'backup-and-skip') throw new Error(`domain '${spec.name}' invalidRecords must be 'backup-and-skip' when present, got ${policy}`)
  for (const table of Object.keys(spec.tables)) {
    if (!UNIT_NAME_RE.test(table)) throw new Error(`domain '${spec.name}' table name '${table}' must match ${String(UNIT_NAME_RE)}`)
  }
  // 盘上的 null 表示「从没写过」，能存 null 的全局槽读回来会变成初始值
  if (spec.global?.schema.safeParse(null).success === true) throw new Error(`domain '${spec.name}' global schema must not accept null`)
  return spec
}

/** 全局槽的句柄。 */
export interface DomainGlobal<G> {
  /** 同步读内存；第一次写之前是 `initial`。 */
  get(): G
  /** 排进写链，落盘后改内存、发通知。 */
  set(value: G): Promise<void>
}

/** 一张表的句柄。记录就是存着的对象，不复制：不要就地改，用 `put`、`update`。 */
export interface KvTable<K extends string, V> {
  get(key: K): V | undefined
  /** 快照，迭代期间落下的写入不影响它。 */
  entries(): IterableIterator<[K, V]>
  keys(): IterableIterator<K>
  readonly size: number
  put(key: K, value: V): Promise<void>
  /** 记录原本就不在时为 false，不写也不发通知。 */
  delete(key: K): Promise<boolean>
  /** 写链上的读改写：`fn` 看到的是排到它时的值，并发的更新不会交错。键不在时报 `missing-key`。 */
  update(key: K, fn: (current: V) => V): Promise<V>
}

export type DomainGlobalHandleOf<S extends DomainSpec> = S extends { readonly global: DomainGlobalSpec<infer G> } ? DomainGlobal<G> : never

/** 一个打开的域。 */
export interface Domain<S extends DomainSpec> {
  readonly name: string
  readonly global: DomainGlobalHandleOf<S>
  /** 同一张表总是同一个句柄。没声明的表抛错。 */
  table<N extends keyof S['tables'] & string>(name: N): KvTable<TableKeyOf<S, N>, TableValueOf<S, N>>
  /** 新的写入立即拒绝，排着的写完（照常发通知）再释放名字。可以重复调用。插件撤销时自动关，不用自己调用。 */
  close(): Promise<void>
}

/** 同 0.12 的 `ctx.storageDomain`，只管调用方插件自己的域。 */
export interface DomainFacility {
  /**
   * 打开一个域：没有文件时是空的，第一次写时建出。已经开着报 `already-open`，版本不同报 `version-mismatch`，文件读不了报 `malformed-medium`，
   * 记录不合 schema 报 `invalid-record`。
   */
  open<S extends DomainSpec>(spec: S): Promise<Domain<S>>
  /** 这个插件开着的域，没类型；要类型的用 `open` 给的句柄。 */
  get(name: string): Domain<DomainSpec> | undefined
  /** 关掉这个插件开着的全部域。 */
  closeAll(): Promise<void>
}

/** 同 0.12 的 `ctx.storage`：只有 `domain`，不开放后端与挂载。 */
export interface StorageService {
  readonly domain: DomainFacility
}

/** 域的一次变化：`table`、`key` 是空串时是全局槽。`put` 带新值，`deleted` 不带。 */
export type DomainChanged =
  | { readonly domain: string; readonly table: string; readonly key: string; readonly operation: 'put'; readonly value: unknown }
  | { readonly domain: string; readonly table: string; readonly key: string; readonly operation: 'deleted'; readonly value?: never }

declare module 'cordis' {
  interface Context {
    storage: StorageService
    storageDomain: DomainFacility
  }

  interface Events {
    /** 这个插件自己的域落盘之后发，同域按写入顺序；只发给拥有这个域的插件，不广播，核心的域不发。监听者抛错只记日志。 */
    'domain/changed'(change: DomainChanged): void
  }
}
