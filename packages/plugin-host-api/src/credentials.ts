/**
 * 凭据（0.12 的 `ctx.credentials` 与 `@deepseek-ai/dsh-credentials`）：配置里只写凭据的引用（环境变量名）或记录的地址
 * （`<scope>/<id>`），值由宿主保管。方法名、参数、结果与两个事件同 0.12（本来就是异步的），`credentialRef`、`credentialKey`
 * 等函数同名同形。
 *
 * 与 0.12 不同：按插件隔离。
 * - 记录与 `set`、`unset` 只在这个插件自己的空间里：照 0.12 写的地址存在这个插件名下，别的插件与 FtAi 自己的记录看不到；
 *   0.12 写下的条目不迁进来。
 * - `resolve`、`describe` 先查自己的空间，再查插件进程的启动环境；别人保管的引用（FtAi 里配的提供方密钥、别的插件存的、0.12
 *   留下的）要用户在界面上允许才读得到，没允许时按没配置返回、不等待，界面提示用户；一方插件不要允许。
 * - `credentials/*-updated` 只发给读得到这一项的插件，只有本宿主里的写入（同 0.12 不观察启动环境）。
 * - 隔离只在接口这一层：插件进程里的插件之间没有隔离，挡不住直接读进程内存或存储的插件。
 * @module
 */
import type { CredentialInfo, CredentialRecordEntry, CredentialRecordInfo, ResolvedCredential } from './generated.ts'

/** 一项凭据的引用：POSIX 风格的环境变量名（如 `DEEPSEEK_API_KEY`）。0.12 的品牌类型，这里就是字符串。 */
export type CredentialRef = string

/**
 * 一条记录的地址 `<scope>/<id>`：`scope` 是写它的插件的名字，`id` 是插件自己的寻址单位。两段都只有小写字母、数字与 `-`，
 * 与引用的文法不相交。0.12 的品牌类型，这里就是字符串。
 */
export type CredentialKey = string

/** API key、提供方的环境变量，或两者都有；两者都没有表示拥有者确认这条路由靠环境自带的鉴权。 */
export interface ApiKeyRecord {
  readonly kind: 'api-key'
  readonly key?: string
  readonly env?: Readonly<Record<string, string>>
}

/** 一次授权的产物，由拥有者按自己的格式写入；宿主不解读它，只要求能往返 JSON。 */
export interface GrantRecord {
  readonly kind: 'grant'
  readonly payload: unknown
}

export type CredentialRecord = ApiKeyRecord | GrantRecord

const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/

/** 同 0.12：校验后返回引用，不合文法时抛 `TypeError`。 */
export function credentialRef(value: string): CredentialRef {
  if (!isCredentialRefName(value)) throw new TypeError(`credential ref "${value}" must match ${String(REF_PATTERN)}`)
  return value
}

/** 同 0.12：这个字符串能不能作为引用名。 */
export function isCredentialRefName(value: string): boolean {
  return REF_PATTERN.test(value)
}

/** 同 0.12：这个字符串能不能作为记录地址的一段。 */
export function isCredentialKeySegment(value: string): boolean {
  return KEY_SEGMENT_PATTERN.test(value)
}

/** 同 0.12：由两段拼出记录的地址，有一段不合文法时抛 `TypeError`。 */
export function credentialKey(scope: string, id: string): CredentialKey {
  for (const segment of [scope, id]) {
    if (!KEY_SEGMENT_PATTERN.test(segment)) throw new TypeError(`credential key segment "${segment}" must match ${String(KEY_SEGMENT_PATTERN)}`)
  }
  return `${scope}/${id}`
}

/** 同 0.12：解析存下的 `<scope>/<id>`，不是恰好两段合法的段时抛 `TypeError`。 */
export function parseCredentialKey(value: string): CredentialKey {
  const segments = value.split('/')
  const [scope, id] = segments
  if (segments.length !== 2 || scope === undefined || id === undefined) throw new TypeError(`credential key "${value}" must be "<scope>/<id>"`)
  return credentialKey(scope, id)
}

/** 同 0.12：地址的 scope 段。 */
export function credentialKeyScope(key: CredentialKey): string {
  return key.slice(0, key.indexOf('/'))
}

/** 同 0.12：地址的 id 段。 */
export function credentialKeyId(key: CredentialKey): string {
  return key.slice(key.indexOf('/') + 1)
}

/**
 * `ctx.credentials` 的形状（0.12 的 `CredentialProvider`）。形状有变：这里只是类型，插件不能提供凭据服务，FtAi 的凭据由宿主保管。
 * 宿主不可用（如钥匙串不可用）时服务撤销，依赖它的插件随之停用。
 */
export interface CredentialProvider {
  /**
   * 解析一个引用；没有配置时为 undefined。每次操作现解析，不跨操作缓存。来源是 `plugin`（自己的空间，或允许读的别的插件的空间）、
   * `env`（插件进程的启动环境）、`keyring` 或 `file`（FtAi 的存储）。别人保管、还没允许的按没有配置。
   */
  resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined>
  /** 描述一个引用，不含值；分层同 `resolve`。`writable` 总是 true：自己的空间排在启动环境之前。 */
  describe(ref: CredentialRef): Promise<CredentialInfo>
  /** 存进自己的空间；空值拒绝（用 `unset`）。不会被启动环境挡住：自己的空间排在前面。 */
  set(ref: CredentialRef, value: string): Promise<void>
  /** 从自己的空间删掉；本来就没有时什么也不做。 */
  unset(ref: CredentialRef): Promise<void>
  /** 读自己的一条记录；没有时为 undefined。 */
  readRecord(key: CredentialKey): Promise<CredentialRecord | undefined>
  describeRecord(key: CredentialKey): Promise<CredentialRecordInfo>
  /** 自己的全部记录，按地址排好。 */
  listRecords(): Promise<readonly CredentialRecordEntry[]>
  /**
   * 串行化的读—改—写，写记录的唯一途径：`mutate` 拿到锁内读到的记录，返回替换它的记录，返回 undefined 表示不改。形状有变：`mutate`
   * 跑在插件进程里，期间宿主持着存储的锁，30 秒内要给出结论，否则这次改动失败（`credentials/modify-timeout`），什么也不写；
   * `mutate` 抛错时同样不写，错误原样抛给调用方。
   */
  modifyRecord(key: CredentialKey, mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>): Promise<CredentialRecord | undefined>
  /** 删掉自己的一条记录；本来就没有时什么也不做。 */
  deleteRecord(key: CredentialKey): Promise<void>
}

declare module 'cordis' {
  interface Context {
    credentials: CredentialProvider
  }

  interface Events {
    /**
     * 这个插件读得到的一个引用变了：自己空间里的 `set`、`unset`，FtAi 或别的插件存的、它读得到的那一项的写入，用户允许或撤销它读。
     * 不发给读不到的插件；启动环境的变化观察不到。监听者抛错只记日志。
     */
    'credentials/reference-updated'(ref: CredentialRef): void
    /** 这个插件自己的一条记录写下或删掉了（`modifyRecord`、`deleteRecord`）。只发给它自己。 */
    'credentials/record-updated'(key: CredentialKey): void
  }
}
