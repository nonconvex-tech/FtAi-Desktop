/**
 * 存储域的落盘（0.12 的 storage-json，文件格式相同）：`single` 整个域是 `<目录>/<名字>.json` 一个文件，`per-record` 是
 * `<目录>/<名字>/<表>/<键>.json` 每条记录一个文件，全局槽在 `global.json`。
 *
 * 这一层不排队：写入顺序归域的写链（storage.ts），这里只保证每次调用原子、落盘后才兑现。
 */
import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { StorageError, UNIT_NAME_RE } from '@ftai/plugin-host-api'

/** 一个单元的静态声明，由域的 spec 投影而来。 */
export interface UnitDescriptor {
  readonly name: string
  readonly version: number
  readonly tables: readonly string[]
  readonly hasGlobal: boolean
  readonly layout?: 'single' | 'per-record' | undefined
  readonly compatibleVersions?: readonly number[] | undefined
}

export interface KvSnapshot {
  readonly tables: Record<string, Record<string, unknown>>
  /** 从没写过或没声明时为 null。 */
  readonly global: unknown
}

export interface KvUnit {
  loadAll(): Promise<KvSnapshot>
  putRecord(table: string, key: string, value: unknown): Promise<void>
  deleteRecord(table: string, key: string): Promise<void>
  /** 把一条记录的文件挪开、留着给人看；只有每条记录一个文件的布局有。 */
  backupRecord?(table: string, key: string): Promise<string>
  setGlobal(value: unknown): Promise<void>
  close(): Promise<void>
}

/** 原子替换文件：同目录写临时文件、fsync、rename，再 fsync 目录（POSIX），崩溃后要么是旧的要么是新的。文件只有本人可读写。 */
export async function writeAtomic(path: string, data: string): Promise<void> {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`)
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(data, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  // rename 之后新值已经在盘上：目录 fsync 失败只影响掉电后的持久性，这时抛错会让调用方回滚内存，内存与磁盘反而不一致
  await syncDirectory(dirname(path)).catch((error: unknown) => { console.error('[plugin-runtime] directory fsync after rename failed:', error) })
}

/** Windows 不能这样打开目录，也不需要。 */
async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** 打开一个单元。域名与表名会进路径：`defineDomain` 查过，这里再查一次，插件可能没经过它。 */
export async function openUnit(descriptor: UnitDescriptor, root: string): Promise<KvUnit> {
  if (!UNIT_NAME_RE.test(descriptor.name)) throw new StorageError('malformed-medium', `invalid unit name '${descriptor.name}'`)
  for (const table of descriptor.tables) {
    if (!UNIT_NAME_RE.test(table)) throw new StorageError('malformed-medium', `invalid table name '${table}' in unit '${descriptor.name}'`)
  }
  await mkdir(root, { recursive: true, mode: 0o700 })
  return descriptor.layout === 'per-record' ? new PerRecordUnit(descriptor, join(root, descriptor.name)) : await openSingleUnit(descriptor, root)
}

function isRecordMap(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 落盘的写入还在进行时 `close` 要等它。 */
class InFlight {
  private closed = false
  private readonly writes = new Set<Promise<void>>()

  constructor(private readonly name: string) {}

  assertOpen(): void {
    if (this.closed) throw new StorageError('closed', `unit '${this.name}' is closed`)
  }

  track(write: Promise<void>): Promise<void> {
    this.writes.add(write)
    // 只在这条跟踪的分支上吞掉：调用方自己等 `write`，拒绝照样看得到
    void write.catch(() => {}).finally(() => { this.writes.delete(write) })
    return write
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled(this.writes)
  }
}

// ---- 整个域一个文件 ----

interface UnitState {
  global: unknown
  readonly tables: Map<string, Map<string, unknown>>
}

function serialize(name: string, version: number, state: UnitState): string {
  const tables: Record<string, Record<string, unknown>> = {}
  for (const [table, records] of state.tables) tables[table] = Object.fromEntries(records)
  return `${JSON.stringify({ unit: { name, version }, global: state.global, tables }, null, 2)}\n`
}

function parseUnit(text: string, descriptor: UnitDescriptor): UnitState {
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch (error) {
    throw new StorageError('malformed-medium', `unit '${descriptor.name}': file is not valid JSON`, { cause: error })
  }
  if (!isRecordMap(document)) throw new StorageError('malformed-medium', `unit '${descriptor.name}': file is not a JSON object`)
  const { unit, global: globalValue, tables } = document
  if (!isRecordMap(unit) || unit['name'] !== descriptor.name || typeof unit['version'] !== 'number') {
    throw new StorageError('malformed-medium', `unit '${descriptor.name}': missing or foreign unit header`)
  }
  if (unit['version'] !== descriptor.version) {
    throw new StorageError('version-mismatch', `unit '${descriptor.name}': stored version ${String(unit['version'])} != expected ${String(descriptor.version)}`)
  }
  // 数组也是 object：当成表读出来每张表都是空的，下一次写就把读不到的记录盖掉了
  if (!isRecordMap(tables)) throw new StorageError('malformed-medium', `unit '${descriptor.name}': tables is not an object`)
  const state: UnitState = { global: globalValue ?? null, tables: new Map() }
  for (const table of descriptor.tables) {
    const records = tables[table]
    if (records === undefined) {
      state.tables.set(table, new Map())
      continue
    }
    if (!isRecordMap(records)) throw new StorageError('malformed-medium', `unit '${descriptor.name}': table '${table}' is not an object`)
    state.tables.set(table, new Map(Object.entries(records)))
  }
  return state
}

async function openSingleUnit(descriptor: UnitDescriptor, root: string): Promise<KvUnit> {
  const path = join(root, `${descriptor.name}.json`)
  let text: string | undefined
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const state = text === undefined
    ? { global: null, tables: new Map(descriptor.tables.map((table) => [table, new Map<string, unknown>()])) }
    : parseUnit(text, descriptor)
  return new SingleUnit(descriptor, path, state)
}

class SingleUnit implements KvUnit {
  private readonly inFlight: InFlight

  constructor(private readonly descriptor: UnitDescriptor, private readonly path: string, private readonly state: UnitState) {
    this.inFlight = new InFlight(descriptor.name)
  }

  async loadAll(): Promise<KvSnapshot> {
    this.inFlight.assertOpen()
    const tables: Record<string, Record<string, unknown>> = {}
    for (const [table, records] of this.state.tables) tables[table] = Object.fromEntries(records)
    return { tables, global: this.state.global }
  }

  async putRecord(table: string, key: string, value: unknown): Promise<void> {
    this.inFlight.assertOpen()
    const records = this.records(table)
    const existed = records.has(key)
    const previous = records.get(key)
    records.set(key, value)
    // 这份内存是下一次整份重写的来源：写失败时要退回去，不然失败的写入会跟着下一次落盘
    await this.publish().catch((error: unknown) => {
      if (existed) records.set(key, previous)
      else records.delete(key)
      throw error
    })
  }

  async deleteRecord(table: string, key: string): Promise<void> {
    this.inFlight.assertOpen()
    const records = this.records(table)
    if (!records.has(key)) return
    const previous = records.get(key)
    records.delete(key)
    await this.publish().catch((error: unknown) => {
      records.set(key, previous)
      throw error
    })
  }

  async setGlobal(value: unknown): Promise<void> {
    this.inFlight.assertOpen()
    if (!this.descriptor.hasGlobal) throw new Error(`unit '${this.descriptor.name}' does not declare a global slot`)
    const previous = this.state.global
    this.state.global = value
    await this.publish().catch((error: unknown) => {
      this.state.global = previous
      throw error
    })
  }

  close(): Promise<void> {
    return this.inFlight.close()
  }

  private records(table: string): Map<string, unknown> {
    const records = this.state.tables.get(table)
    if (records === undefined) throw new Error(`unit '${this.descriptor.name}' does not declare table '${table}'`)
    return records
  }

  /** async：序列化同步抛错（BigInt、循环引用）也变成拒绝，调用方的回滚才接得住。 */
  private async publish(): Promise<void> {
    return await this.inFlight.track(writeAtomic(this.path, serialize(this.descriptor.name, this.descriptor.version, this.state)))
  }
}

// ---- 每条记录一个文件 ----

/** 键会成为路径的一段。 */
const SAFE_KEY_RE = /^[a-zA-Z0-9_-]+$/

function assertSafeKey(unit: string, key: string): void {
  if (!SAFE_KEY_RE.test(key)) throw new Error(`unit '${unit}': per-record key '${key}' is not path-safe (must match ${String(SAFE_KEY_RE)})`)
}

function acceptedVersions(descriptor: UnitDescriptor): readonly number[] {
  return [descriptor.version, ...descriptor.compatibleVersions ?? []]
}

/** 读一条记录的文件：读不了、不是这个格式或版本不认的算不存在，一个坏文件不连累整个域。 */
async function readRecord(path: string, versions: readonly number[]): Promise<unknown> {
  let document: unknown
  try {
    document = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
  if (!isRecordMap(document) || typeof document['version'] !== 'number' || !versions.includes(document['version'])) return undefined
  return document['record']
}

async function loadTable(records: Map<string, unknown>, versions: readonly number[], dir: string): Promise<boolean> {
  const files = await readdir(dir, { withFileTypes: true })
  const loaded = await Promise.all(files.map(async (file) => {
    if (!file.name.endsWith('.json')) return undefined
    const key = file.name.slice(0, -'.json'.length)
    if (!SAFE_KEY_RE.test(key)) return undefined
    const record = await readRecord(join(dir, file.name), versions)
    return record === undefined ? undefined : [key, record] as const
  }))
  for (const record of loaded) if (record !== undefined) records.set(...record)
  return files.some((file) => file.name.endsWith('.json'))
}

/**
 * 新目录里什么也没有时，用同名的整域文件（这个域以前是 `single` 布局）补出每条记录的文件；旧文件留着不动。
 * 版本不认的、别的域的、读不了的旧文件不碰：记录没人担保，按当前版本盖戳会在 schema 校验时变成错误。
 */
async function bootstrapFromSingle(descriptor: UnitDescriptor, dir: string, state: UnitState): Promise<void> {
  let text: string
  try {
    text = await readFile(join(dirname(dir), `${descriptor.name}.json`), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    return
  }
  if (!isRecordMap(document) || !isRecordMap(document['unit']) || !isRecordMap(document['tables'])) return
  const { name, version } = document['unit']
  if (name !== descriptor.name || typeof version !== 'number' || !acceptedVersions(descriptor).includes(version)) return
  for (const [table, records] of Object.entries(document['tables'])) {
    const target = state.tables.get(table)
    if (target === undefined || !isRecordMap(records)) continue
    for (const [key, value] of Object.entries(records)) {
      const path = join(dir, table, `${key}.json`)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeAtomic(path, serializeRecord(descriptor.version, value))
      target.set(key, value)
    }
  }
}

function serializeRecord(version: number, value: unknown): string {
  return `${JSON.stringify({ version, record: value }, null, 2)}\n`
}

/** 目录就是状态，这里不留内存：活的内存在域里（storage.ts），写失败时文件与内存都没变。 */
class PerRecordUnit implements KvUnit {
  private readonly inFlight: InFlight

  constructor(private readonly descriptor: UnitDescriptor, private readonly dir: string) {
    this.inFlight = new InFlight(descriptor.name)
  }

  async loadAll(): Promise<KvSnapshot> {
    this.inFlight.assertOpen()
    const versions = acceptedVersions(this.descriptor)
    const state: UnitState = { global: null, tables: new Map(this.descriptor.tables.map((table) => [table, new Map<string, unknown>()])) }
    let entries: Dirent[] = []
    try {
      entries = await readdir(this.dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const found = await Promise.all(entries.map(async (entry) => {
      const records = entry.isDirectory() ? state.tables.get(entry.name) : undefined
      if (records !== undefined) return await loadTable(records, versions, join(this.dir, entry.name))
      if (entry.name !== 'global.json' || !this.descriptor.hasGlobal) return false
      const global = await readRecord(join(this.dir, entry.name), versions)
      if (global !== undefined) state.global = global
      return true
    }))
    if (!found.some(Boolean)) await bootstrapFromSingle(this.descriptor, this.dir, state)
    const tables: Record<string, Record<string, unknown>> = {}
    for (const [table, records] of state.tables) tables[table] = Object.fromEntries(records)
    return { tables, global: state.global }
  }

  async putRecord(table: string, key: string, value: unknown): Promise<void> {
    this.inFlight.assertOpen()
    assertSafeKey(this.descriptor.name, key)
    await this.inFlight.track(this.writeDocument(join(this.tableDir(table), `${key}.json`), value))
  }

  async deleteRecord(table: string, key: string): Promise<void> {
    this.inFlight.assertOpen()
    assertSafeKey(this.descriptor.name, key)
    await this.inFlight.track(rm(join(this.tableDir(table), `${key}.json`), { force: true }))
  }

  /** 挪成 `<键>.json.bak.<时间>`：不再以 `.json` 结尾，之后的读取都看不到它，内容留着。同一分钟内再挪一次时盖掉上一份。 */
  async backupRecord(table: string, key: string): Promise<string> {
    this.inFlight.assertOpen()
    assertSafeKey(this.descriptor.name, key)
    const path = join(this.tableDir(table), `${key}.json`)
    const moved = `${path}.bak.${backupStamp(new Date())}`
    await this.inFlight.track(rename(path, moved))
    return moved
  }

  async setGlobal(value: unknown): Promise<void> {
    this.inFlight.assertOpen()
    if (!this.descriptor.hasGlobal) throw new Error(`unit '${this.descriptor.name}' does not declare a global slot`)
    await this.inFlight.track(this.writeDocument(join(this.dir, 'global.json'), value))
  }

  close(): Promise<void> {
    return this.inFlight.close()
  }

  private tableDir(table: string): string {
    if (!this.descriptor.tables.includes(table)) throw new Error(`unit '${this.descriptor.name}' does not declare table '${table}'`)
    return join(this.dir, table)
  }

  private async writeDocument(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeAtomic(path, serializeRecord(this.descriptor.version, value))
  }
}

function backupStamp(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(now.getFullYear())}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}`
}
