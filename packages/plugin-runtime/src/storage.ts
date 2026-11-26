/**
 * `ctx.storageDomain`、`ctx.storage`（接口在 `@ftai/plugin-host-api`）的实现，同 0.12 的 storage-domain，只在插件进程里：
 *
 * - 按插件隔离：宿主经 `activate` 给每个插件一个数据目录，域放在它的 `storages/` 下。按调用方（`this.ctx`）找到插件，
 *   同名的域互不相干，也碰不到宿主的 `$FTAI_HOST_HOME/storages/`；
 * - 读同步取内存；每个域一条写链：先落盘，成功后改内存，再通知。写失败时内存不动，读到的与盘上一致；
 * - 句柄绑在打开它的作用域上：撤销时等写链写完再关，名字释放之后重新启用不会报 `already-open`。硬杀来不及写的会丢，
 *   文件靠原子替换不坏。
 */
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import {
  DomainError,
  type Domain, type DomainChanged, type DomainFacility, type DomainGlobal, type DomainSpec, type KvTable, type StorageService,
} from '@ftai/plugin-host-api'
import { openUnit, type KvUnit, type UnitDescriptor } from './storage-json.js'

type ServiceClass = new (ctx: Context) => Service

/** 这几个服务要 runner 给的：调用者所属的插件、它的数据目录，以及只发给它的通知。 */
export interface PluginDataPort {
  pluginOf(ctx: Context): string | undefined
  /** 宿主给的数据目录；没有时抛错。 */
  dataDirOf(plugin: string): string
  emit(plugin: string, event: string, ...args: unknown[]): void
}

/** 调用者所属的插件。`agent.ctx` 不属于任何插件，要用插件自己的 `ctx`。 */
export function ownerOf(port: Pick<PluginDataPort, 'pluginOf'>, ctx: Context, service: string): string {
  const plugin = port.pluginOf(ctx)
  if (plugin === undefined) throw new Error(`ctx.${service} belongs to a plugin; use the plugin's ctx, not agent.ctx`)
  return plugin
}

interface TableHost {
  readonly domainName: string
  readonly unit: KvUnit
  enqueue<T>(job: () => Promise<T>): Promise<T>
  assertReadable(): void
  emitChanged(change: DomainChanged): void
}

const noop = (): void => {}

class KvTableImpl implements KvTable<string, unknown> {
  constructor(private readonly host: TableHost, private readonly tableName: string, private readonly records: Map<string, unknown>) {}

  get(key: string): unknown {
    this.host.assertReadable()
    return this.records.get(key)
  }

  entries(): IterableIterator<[string, unknown]> {
    this.host.assertReadable()
    return [...this.records.entries()][Symbol.iterator]()
  }

  keys(): IterableIterator<string> {
    this.host.assertReadable()
    return [...this.records.keys()][Symbol.iterator]()
  }

  get size(): number {
    this.host.assertReadable()
    return this.records.size
  }

  put(key: string, value: unknown): Promise<void> {
    return this.host.enqueue(async () => {
      await this.host.unit.putRecord(this.tableName, key, value)
      this.records.set(key, value)
      this.host.emitChanged({ domain: this.host.domainName, table: this.tableName, key, operation: 'put', value })
    })
  }

  delete(key: string): Promise<boolean> {
    return this.host.enqueue(async () => {
      // 在不在要看排到这一步时：前面排着的 put 可能正好写了这个键
      if (!this.records.has(key)) return false
      await this.host.unit.deleteRecord(this.tableName, key)
      this.records.delete(key)
      this.host.emitChanged({ domain: this.host.domainName, table: this.tableName, key, operation: 'deleted' })
      return true
    })
  }

  update(key: string, fn: (current: unknown) => unknown): Promise<unknown> {
    return this.host.enqueue(async () => {
      if (!this.records.has(key)) throw new DomainError('missing-key', `domain '${this.host.domainName}' table '${this.tableName}' has no record '${key}' to update`)
      const next = fn(this.records.get(key))
      await this.host.unit.putRecord(this.tableName, key, next)
      this.records.set(key, next)
      this.host.emitChanged({ domain: this.host.domainName, table: this.tableName, key, operation: 'put', value: next })
      return next
    })
  }
}

/** 一个打开的域：内存里的状态与它的写链。 */
class DomainImpl {
  readonly name: string
  private readonly tables = new Map<string, KvTableImpl>()
  private globalValue: unknown
  private readonly globalHandle: DomainGlobal<unknown> | undefined
  /** 写链的尾：每一环都已经接住拒绝（调用方看自己那一环的结果），`close` 等它不会失败。 */
  private chain: Promise<void> = Promise.resolve()
  /** `close` 开始后新的写入拒绝，排着的继续写完；读到彻底关上为止都有效。 */
  private disposing = false
  private isClosed = false
  private markClosed!: () => void
  /** 彻底关上时兑现。 */
  readonly closed = new Promise<void>((resolve) => { this.markClosed = resolve })
  private disposal: Promise<void> | undefined

  constructor(
    spec: DomainSpec,
    private readonly unit: KvUnit,
    records: Map<string, Map<string, unknown>>,
    globalValue: unknown,
    private readonly emit: (change: DomainChanged) => void,
    private readonly onClosed: () => void,
  ) {
    this.name = spec.name
    const host: TableHost = {
      domainName: spec.name,
      unit,
      enqueue: (job) => this.enqueue(job),
      assertReadable: () => { this.assertReadable() },
      emitChanged: emit,
    }
    for (const [table, tableRecords] of records) this.tables.set(table, new KvTableImpl(host, table, tableRecords))
    this.globalValue = globalValue
    this.globalHandle = spec.global === undefined ? undefined : {
      get: () => {
        this.assertReadable()
        return this.globalValue
      },
      set: (value) => this.enqueue(async () => {
        await this.unit.setGlobal(value)
        this.globalValue = value
        this.emit({ domain: this.name, table: '', key: '', operation: 'put', value })
      }),
    }
  }

  get global(): DomainGlobal<unknown> {
    if (this.globalHandle === undefined) throw new Error(`domain '${this.name}' declares no global`)
    return this.globalHandle
  }

  table(name: string): KvTable<string, unknown> {
    const table = this.tables.get(name)
    if (table === undefined) throw new Error(`domain '${this.name}' declares no table '${name}'`)
    return table
  }

  close(): Promise<void> {
    this.disposal ??= this.runClose()
    return this.disposal
  }

  private async runClose(): Promise<void> {
    this.disposing = true
    await this.chain
    await this.unit.close()
    this.isClosed = true
    // 写链写完才放开名字：接手的一代读到的一定是全部写入之后的文件
    this.onClosed()
    this.markClosed()
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    if (this.disposing) return Promise.reject(new DomainError('closed', `domain '${this.name}' is closed`))
    const result = this.chain.then(job)
    this.chain = result.then(noop, noop)
    return result
  }

  private assertReadable(): void {
    if (this.isClosed) throw new DomainError('closed', `domain '${this.name}' is closed`)
  }
}

function parseRecord(domain: string, table: string, key: string, parse: () => unknown): unknown {
  try {
    return parse()
  } catch (error) {
    const slot = table === '' ? 'global' : `record '${key}' in table '${table}'`
    throw new DomainError('invalid-record', `domain '${domain}': stored ${slot} does not match its schema`, { detail: { table, key }, cause: error })
  }
}

function descriptorOf(spec: DomainSpec): UnitDescriptor {
  return { name: spec.name, version: spec.version, tables: Object.keys(spec.tables), hasGlobal: spec.global !== undefined, layout: spec.layout, compatibleVersions: spec.compatibleVersions }
}

/** 一个插件开着的域。 */
class PluginDomains {
  private readonly domains = new Map<string, DomainImpl>()
  /** 打开中与开着的名字：同时打开同一个域的第二次当场失败。 */
  private readonly reserved = new Set<string>()

  constructor(private readonly root: () => string, private readonly emit: (change: DomainChanged) => void) {}

  async open(spec: DomainSpec): Promise<DomainImpl> {
    if (this.reserved.has(spec.name)) throw new DomainError('already-open', `domain '${spec.name}' is already open`)
    this.reserved.add(spec.name)
    try {
      const unit = await openUnit(descriptorOf(spec), this.root())
      try {
        const snapshot = await unit.loadAll()
        const tables = new Map<string, Map<string, unknown>>()
        for (const [table, tableSpec] of Object.entries(spec.tables)) {
          const records = new Map<string, unknown>()
          for (const [key, raw] of Object.entries(snapshot.tables[table] ?? {})) {
            let parsed: unknown
            try {
              parsed = parseRecord(spec.name, table, key, () => tableSpec.valueSchema.parse(raw))
            } catch (error) {
              if (spec.invalidRecords !== 'backup-and-skip' || unit.backupRecord === undefined) throw error
              const moved = await unit.backupRecord(table, key)
              console.error(`[plugin-runtime] domain '${spec.name}': stored record '${key}' in table '${table}' failed schema validation; moved to '${moved}' and treated as absent. Cause: ${String((error as DomainError).cause)}`)
              continue
            }
            records.set(key, parsed)
          }
          tables.set(table, records)
        }
        const globalSpec = spec.global
        // 盘上的 null 是从没写过：给初始值，不落盘，第一次 `set` 才写
        const global = globalSpec === undefined ? undefined
          : snapshot.global === null ? globalSpec.initial
            : parseRecord(spec.name, '', '', () => globalSpec.schema.parse(snapshot.global))
        const domain = new DomainImpl(spec, unit, tables, global, this.emit, () => {
          this.domains.delete(spec.name)
          this.reserved.delete(spec.name)
        })
        this.domains.set(spec.name, domain)
        return domain
      } catch (error) {
        await unit.close()
        throw error
      }
    } catch (error) {
      this.reserved.delete(spec.name)
      throw error
    }
  }

  get(name: string): DomainImpl | undefined {
    return this.domains.get(name)
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.domains.values()].map((domain) => domain.close()))
  }
}

export function storageServices(port: PluginDataPort): { storage: ServiceClass; storageDomain: ServiceClass } {
  const plugins = new Map<string, PluginDomains>()

  const domainsOf = (ctx: Context): PluginDomains => {
    const plugin = ownerOf(port, ctx, 'storageDomain')
    let domains = plugins.get(plugin)
    if (domains === undefined) {
      domains = new PluginDomains(() => join(port.dataDirOf(plugin), 'storages'), (change) => { port.emit(plugin, 'domain/changed', change) })
      plugins.set(plugin, domains)
    }
    return domains
  }

  // 方法写在原型上：cordis 经服务访问时 `this.ctx` 是调用者的上下文，据此找到插件（同 services.ts）
  class StorageDomain extends Service implements DomainFacility {
    constructor(ctx: Context) {
      super(ctx, 'storageDomain')
    }

    async open<S extends DomainSpec>(spec: S): Promise<Domain<S>> {
      const domains = domainsOf(this.ctx)
      let opening!: Promise<DomainImpl>
      // 打开之前就挂上：打开途中插件撤销时，撤销要等打开结束、把它关上，不留下占着名字的句柄。作用域已撤销时这里抛错，不开
      const release = this.ctx.effect(() => {
        opening = domains.open(spec)
        return async () => {
          const domain = await opening.catch(() => undefined)
          await domain?.close()
        }
      }, `storageDomain.open(${spec.name})`)
      // 关上之后（调用方自己关的、或打开失败）从作用域摘掉
      void opening.then((domain) => domain.closed).catch(noop).finally(() => { void release() })
      return await opening as unknown as Domain<S>
    }

    get(name: string): Domain<DomainSpec> | undefined {
      return domainsOf(this.ctx).get(name) as unknown as Domain<DomainSpec> | undefined
    }

    async closeAll(): Promise<void> {
      await domainsOf(this.ctx).closeAll()
    }
  }

  class Storage extends Service implements StorageService {
    constructor(ctx: Context) {
      super(ctx, 'storage')
    }

    /** 经调用方的上下文取：同 `ctx.storageDomain`，只管调用方插件自己的域。不要求插件另外声明依赖它。 */
    get domain(): DomainFacility {
      return this.ctx.reflect.get('storageDomain', false) as DomainFacility
    }
  }

  return { storage: Storage, storageDomain: StorageDomain }
}
