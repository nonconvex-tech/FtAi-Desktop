import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { DomainError, StorageError, defineDomain, domainTable, type DomainChanged, type DomainFacility, type DomainSpec, type StorageService } from '@ftai/plugin-host-api'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { PluginEvents } from '../src/plugin-events.ts'
import { storageServices } from '../src/storage.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const NOTES = defineDomain({
  name: 'notes',
  version: 1,
  global: { schema: z.object({ count: z.number() }), initial: { count: 0 } },
  tables: { items: domainTable<string, { text: string }>(z.object({ text: z.string() })) },
})

/** 真的 cordis 上下文与真的文件：插件按名字各有一个数据目录，与宿主经 `activate` 给的一样。 */
async function world() {
  const home = mkdtempSync(join(tmpdir(), 'ftai-storage-'))
  dirs.push(home)
  const root = new Context()
  const events = new PluginEvents()
  const { storage, storageDomain } = storageServices({
    pluginOf: (ctx) => (ctx.fiber.runtime === null ? undefined : ctx.fiber.name),
    dataDirOf: (plugin) => join(home, plugin),
    emit: (plugin, event, ...args) => { events.emit(plugin, event, ...args) },
  })
  await Promise.all([root.plugin(storageDomain), root.plugin(storage)])
  /** 名为 `name` 的插件；`use` 在它激活时跑，返回它的 fiber。 */
  const plugin = async (name: string, use: (ctx: Context & { storageDomain: DomainFacility; storage: StorageService }) => Promise<void>, inject: string[] = ['storageDomain']) => {
    let failure: unknown
    const fiber = root.plugin({
      name,
      inject,
      async apply(ctx: Context) {
        await use(ctx as never).catch((error: unknown) => { failure = error })
      },
    })
    await fiber
    if (failure !== undefined) throw failure as Error
    return fiber as unknown as { dispose(): Promise<void> }
  }
  return { home, plugin, events }
}

function fileOf(home: string, plugin: string, domain: string): { tables: Record<string, Record<string, unknown>>; global: unknown; unit: unknown } {
  return JSON.parse(readFileSync(join(home, plugin, 'storages', `${domain}.json`), 'utf8')) as never
}

describe('ctx.storageDomain', () => {
  it('keeps domains of the same name apart between plugins', async () => {
    const { home, plugin } = await world()
    let bSees: unknown
    await plugin('a', async (ctx) => {
      const domain = await ctx.storageDomain.open(NOTES)
      await domain.table('items').put('k', { text: 'from a' })
    })
    await plugin('b', async (ctx) => {
      const domain = await ctx.storageDomain.open(NOTES)
      bSees = domain.table('items').get('k')
      await domain.table('items').put('k', { text: 'from b' })
    })
    expect(bSees).toBeUndefined()
    expect(fileOf(home, 'a', 'notes').tables['items']).toEqual({ k: { text: 'from a' } })
    expect(fileOf(home, 'b', 'notes').tables['items']).toEqual({ k: { text: 'from b' } })
    // 同 0.12 的文件格式
    expect(fileOf(home, 'a', 'notes').unit).toEqual({ name: 'notes', version: 1 })
  })

  it('cannot reach outside the plugin directory, even without defineDomain', async () => {
    const { home, plugin } = await world()
    await plugin('a', async (ctx) => {
      await expect(ctx.storageDomain.open({ name: '../../escape', version: 1, tables: {} } as DomainSpec)).rejects.toMatchObject({ code: 'malformed-medium' })
      await expect(ctx.storageDomain.open({ name: 'ok', version: 1, tables: { '../x': domainTable(z.string()) } })).rejects.toBeInstanceOf(StorageError)
      // 名字一样的核心域在别的目录
      await (await ctx.storageDomain.open({ name: 'schedule', version: 1, tables: {} })).close()
    })
    expect(existsSync(join(home, 'escape.json'))).toBe(false)
    expect(existsSync(join(home, 'storages'))).toBe(false)
  })

  it('reads synchronously from memory, writes to disk before memory, and notifies in write order', async () => {
    const { home, plugin, events } = await world()
    const seen: { key: string; onDisk: unknown; inMemory: unknown }[] = []
    await plugin('a', async (ctx) => {
      const table = (await ctx.storageDomain.open(NOTES)).table('items')
      events.listen('a', 'domain/changed', (change: DomainChanged) => {
        // 通知的时候盘上与内存都已经是新值
        seen.push({ key: change.key, onDisk: fileOf(home, 'a', 'notes').tables['items']?.[change.key], inMemory: table.get(change.key) })
      })
      const first = table.put('one', { text: '1' })
      const second = table.put('two', { text: '2' })
      // 还没落盘：内存还是旧的
      expect(table.get('one')).toBeUndefined()
      expect(table.size).toBe(0)
      await Promise.all([first, second])
      expect(table.get('one')).toEqual({ text: '1' })
      expect([...table.keys()]).toEqual(['one', 'two'])
    })
    expect(seen).toEqual([
      { key: 'one', onDisk: { text: '1' }, inMemory: { text: '1' } },
      { key: 'two', onDisk: { text: '2' }, inMemory: { text: '2' } },
    ])
  })

  it('leaves memory untouched and reports the error when the write fails', async () => {
    const { home, plugin, events } = await world()
    const changes: unknown[] = []
    await plugin('a', async (ctx) => {
      const domain = await ctx.storageDomain.open(NOTES)
      const table = domain.table('items')
      await table.put('kept', { text: 'old' })
      events.listen('a', 'domain/changed', (change: DomainChanged) => { changes.push(change) })
      // 目录没了：写不进去（root 也一样，不靠权限位）
      rmSync(join(home, 'a', 'storages'), { recursive: true })
      await expect(table.put('kept', { text: 'new' })).rejects.toThrow()
      await expect(table.put('other', { text: 'x' })).rejects.toThrow()
      await expect(domain.global.set({ count: 9 })).rejects.toThrow()
      expect(table.get('kept')).toEqual({ text: 'old' })
      expect(table.get('other')).toBeUndefined()
      expect(domain.global.get()).toEqual({ count: 0 })
      // 目录回来之后的下一次写不带上失败过的内容
      mkdirSync(join(home, 'a', 'storages'))
      await table.put('after', { text: 'y' })
    })
    expect(fileOf(home, 'a', 'notes').tables['items']).toEqual({ kept: { text: 'old' }, after: { text: 'y' } })
    expect(changes).toHaveLength(1)
  })

  it('rolls back and stays usable when a value cannot be serialized', async () => {
    const { plugin } = await world()
    await plugin('a', async (ctx) => {
      const domain = await ctx.storageDomain.open(NOTES)
      await expect(domain.table('items').put('bad', { text: 1n } as never)).rejects.toBeDefined()
      expect(domain.table('items').get('bad')).toBeUndefined()
      await domain.table('items').put('good', { text: 'still works' })
      expect(domain.table('items').get('good')).toEqual({ text: 'still works' })
    })
  })

  it('runs update as a read-modify-write on the chain', async () => {
    const { plugin } = await world()
    await plugin('a', async (ctx) => {
      const counters = defineDomain({ name: 'counters', version: 1, tables: { n: domainTable<string, number>(z.number()) } })
      const table = (await ctx.storageDomain.open(counters)).table('n')
      await expect(table.update('k', (value) => value + 1)).rejects.toMatchObject({ code: 'missing-key' })
      await table.put('k', 0)
      await Promise.all(Array.from({ length: 10 }, () => table.update('k', (value) => value + 1)))
      expect(table.get('k')).toBe(10)
      // 排在同一条链上：前面排着的 put 算数
      const put = table.put('later', 1)
      await expect(table.delete('later')).resolves.toBe(true)
      await put
      await expect(table.delete('later')).resolves.toBe(false)
    })
  })

  it('binds handles to the plugin: revoking waits for the chain, and re-enabling does not report already-open', async () => {
    const { home, plugin } = await world()
    let pending: Promise<void> | undefined
    const first = await plugin('a', async (ctx) => {
      const table = (await ctx.storageDomain.open(NOTES)).table('items')
      // 没等它就撤销
      pending = table.put('late', { text: 'flushed' })
      await expect(ctx.storageDomain.open(NOTES)).rejects.toMatchObject({ code: 'already-open' })
    })
    await first.dispose()
    await pending
    expect(fileOf(home, 'a', 'notes').tables['items']).toEqual({ late: { text: 'flushed' } })
    let read: unknown
    await plugin('a', async (ctx) => {
      read = (await ctx.storageDomain.open(NOTES)).table('items').get('late')
    })
    expect(read).toEqual({ text: 'flushed' })
  })

  it('rejects writes as soon as close begins and reads once it finished; close is idempotent and frees the name', async () => {
    const { plugin } = await world()
    await plugin('a', async (ctx) => {
      const domain = await ctx.storageDomain.open(NOTES)
      const table = domain.table('items')
      const queued = table.put('queued', { text: 'q' })
      const closing = domain.close()
      await expect(table.put('late', { text: 'x' })).rejects.toMatchObject({ code: 'closed' })
      expect(domain.close()).toBe(closing)
      await closing
      await queued
      expect(() => table.get('queued')).toThrow(DomainError)
      expect(ctx.storageDomain.get('notes')).toBeUndefined()
      const again = await ctx.storageDomain.open(NOTES)
      expect(again.table('items').get('queued')).toEqual({ text: 'q' })
    })
  })

  it('serves the initial global without writing it, and validates at the durable boundary', async () => {
    const { home, plugin } = await world()
    await plugin('a', async (ctx) => {
      const domain = await ctx.storageDomain.open(NOTES)
      expect(domain.global.get()).toEqual({ count: 0 })
      expect(existsSync(join(home, 'a', 'storages', 'notes.json'))).toBe(false)
      await domain.global.set({ count: 2 })
      await domain.close()
      expect(fileOf(home, 'a', 'notes').global).toEqual({ count: 2 })
      expect((await ctx.storageDomain.open(NOTES)).global.get()).toEqual({ count: 2 })
    })
    const dir = join(home, 'b', 'storages')
    mkdirSync(dir, { recursive: true })
    const write = (document: unknown): void => { writeFileSync(join(dir, 'notes.json'), typeof document === 'string' ? document : JSON.stringify(document)) }
    await plugin('b', async (ctx) => {
      write('{ not json')
      await expect(ctx.storageDomain.open(NOTES)).rejects.toMatchObject({ code: 'malformed-medium' })
      write({ unit: { name: 'other', version: 1 }, global: null, tables: {} })
      await expect(ctx.storageDomain.open(NOTES)).rejects.toMatchObject({ code: 'malformed-medium' })
      write({ unit: { name: 'notes', version: 1 }, global: null, tables: [] })
      await expect(ctx.storageDomain.open(NOTES)).rejects.toMatchObject({ code: 'malformed-medium' })
      write({ unit: { name: 'notes', version: 2 }, global: null, tables: {} })
      await expect(ctx.storageDomain.open(NOTES)).rejects.toMatchObject({ code: 'version-mismatch' })
      write({ unit: { name: 'notes', version: 1 }, global: null, tables: { items: { bad: { text: 1 } } } })
      await expect(ctx.storageDomain.open(NOTES)).rejects.toMatchObject({ code: 'invalid-record', detail: { table: 'items', key: 'bad' } })
      write({ unit: { name: 'notes', version: 1 }, global: { count: 'x' }, tables: {} })
      await expect(ctx.storageDomain.open(NOTES)).rejects.toMatchObject({ code: 'invalid-record', detail: { table: '', key: '' } })
      // 失败不占名字
      write({ unit: { name: 'notes', version: 1 }, global: null, tables: {} })
      await ctx.storageDomain.open(NOTES)
    })
  })

  it('stores per-record domains one file each, moves bad records aside, and seeds from an old single file', async () => {
    const { home, plugin } = await world()
    const spec = defineDomain({
      name: 'cache',
      version: 2,
      compatibleVersions: [1],
      layout: 'per-record',
      invalidRecords: 'backup-and-skip',
      tables: { rows: domainTable<string, { n: number }>(z.object({ n: z.number() })) },
    })
    const rows = join(home, 'a', 'storages', 'cache', 'rows')
    await plugin('a', async (ctx) => {
      const domain = await ctx.storageDomain.open(spec)
      await domain.table('rows').put('good', { n: 1 })
      await expect(domain.table('rows').put('../bad', { n: 1 })).rejects.toThrow('path-safe')
      await domain.close()
      expect(JSON.parse(readFileSync(join(rows, 'good.json'), 'utf8'))).toEqual({ version: 2, record: { n: 1 } })
      writeFileSync(join(rows, 'older.json'), JSON.stringify({ version: 1, record: { n: 2 } }))
      writeFileSync(join(rows, 'stale.json'), JSON.stringify({ version: 0, record: { n: 3 } }))
      writeFileSync(join(rows, 'wrong.json'), JSON.stringify({ version: 2, record: { n: 'x' } }))
      const reopened = await ctx.storageDomain.open(spec)
      expect(Object.fromEntries(reopened.table('rows').entries())).toEqual({ good: { n: 1 }, older: { n: 2 } })
      await reopened.close()
      expect(readdirSync(rows).some((file) => file.startsWith('wrong.json.bak.'))).toBe(true)
    })
    const dir = join(home, 'b', 'storages')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'cache.json'), JSON.stringify({ unit: { name: 'cache', version: 1 }, global: null, tables: { rows: { seeded: { n: 7 } } } }))
    await plugin('b', async (ctx) => {
      expect((await ctx.storageDomain.open(spec)).table('rows').get('seeded')).toEqual({ n: 7 })
    })
    expect(existsSync(join(dir, 'cache', 'rows', 'seeded.json'))).toBe(true)
    expect(existsSync(join(dir, 'cache.json'))).toBe(true)
  })

  it('only closes the calling plugin\'s domains and only lists its own', async () => {
    const { plugin } = await world()
    let bDomain: { close(): Promise<void>; table(name: 'items'): { put(key: string, value: { text: string }): Promise<void> } } | undefined
    await plugin('b', async (ctx) => { bDomain = await ctx.storageDomain.open(NOTES) })
    await plugin('a', async (ctx) => {
      await ctx.storageDomain.open(NOTES)
      await ctx.storageDomain.closeAll()
      expect(ctx.storageDomain.get('notes')).toBeUndefined()
    })
    await bDomain!.table('items').put('still', { text: 'open' })
  })
})

describe('ctx.storage', () => {
  it('opens only domains: same facility for the calling plugin, with no other dependency declared', async () => {
    const { home, plugin } = await world()
    await plugin('a', async (ctx) => {
      const domain = await ctx.storage.domain.open(NOTES)
      await domain.table('items').put('k', { text: 'v' })
      expect(ctx.storage.domain.get('notes')).toBeDefined()
      expect('backend' in ctx.storage).toBe(false)
      expect('mount' in ctx.storage).toBe(false)
    }, ['storage'])
    expect(fileOf(home, 'a', 'notes').tables['items']).toEqual({ k: { text: 'v' } })
  })
})

describe('defineDomain', () => {
  it('fails loud on names, versions and nullable globals', () => {
    expect(() => defineDomain({ name: 'Bad-Name', version: 1, tables: {} })).toThrow('must match')
    expect(() => defineDomain({ name: 'ok', version: -1, tables: {} })).toThrow('non-negative')
    expect(() => defineDomain({ name: 'ok', version: 1, compatibleVersions: [1], tables: {} })).toThrow('below version')
    expect(() => defineDomain({ name: 'ok', version: 1, tables: { 'A b': domainTable(z.string()) } })).toThrow('must match')
    expect(() => defineDomain({ name: 'ok', version: 1, global: { schema: z.string().nullable(), initial: '' }, tables: {} })).toThrow('must not accept null')
  })
})
