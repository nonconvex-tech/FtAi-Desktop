/**
 * `ctx.sessionProjectionCache`（接口在 `@ftai/plugin-host-api` 的 session-history.ts）：不在内存里的
 * 会话的投影缓存。全在插件进程里：续折用 `ProjectionRuntime.restore`（同一份已注册的投影），缓存存在调用方插件自己的缓存目录，宿主不托管。
 *
 * 每个插件一份文件（`<cacheDir>/session-projections.json`），第一次读时同步读入，之后只读内存；`coldSnapshot` 折完把检查点写回，
 * 写盘合并成一次、失败不报（同 0.12：缓存只是加速，丢了从日志重折）。一行记下会话的身份（建立时间、目录、是否分叉、继承数），
 * 身份对不上的行不用：同一个 id 可能已经是另一个会话。
 * @module
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Service, type Context } from 'cordis'
import type { ProjectionCheckpoint, ProjectionSnapshot, SessionEvent, SessionLogHeader, SessionProjectionCache } from '@ftai/plugin-host-api'
import type { ProjectionRuntime } from './projections.js'

const CACHE_FILE = 'session-projections.json'
const CACHE_VERSION = 1

/** 会话的身份：同一个 id 的行只有这几项都对上才用。 */
interface Identity {
  readonly createdAt: number
  readonly cwd: string | null
  readonly isSeeded: boolean
  readonly inheritedEventCount: number
}

interface Row {
  readonly identity: Identity
  readonly checkpoint: ProjectionCheckpoint
}

interface CacheFile {
  readonly version: number
  readonly sessions: Record<string, Row>
}

/** 一个插件的缓存：内存里的行与写盘的排队。 */
class PluginCache {
  private dirty = false
  private writing: Promise<void> | undefined

  constructor(private readonly dir: string, readonly rows: Map<string, Row>) {}

  static load(dir: string): PluginCache {
    let rows = new Map<string, Row>()
    try {
      const file = JSON.parse(readFileSync(join(dir, CACHE_FILE), 'utf8')) as CacheFile
      if (file.version === CACHE_VERSION && typeof file.sessions === 'object' && file.sessions !== null) rows = new Map(Object.entries(file.sessions))
    } catch {
      // 没有或读不出：当作空的，之后重折重写
    }
    return new PluginCache(dir, rows)
  }

  /** 记下一行并排一次写盘；写盘期间又有新行时，写完再写一次。 */
  put(sessionId: string, row: Row): void {
    this.rows.set(sessionId, row)
    this.dirty = true
    this.writing ??= this.flush().finally(() => { this.writing = undefined })
  }

  private async flush(): Promise<void> {
    while (this.dirty) {
      this.dirty = false
      const file: CacheFile = { version: CACHE_VERSION, sessions: Object.fromEntries(this.rows) }
      const target = join(this.dir, CACHE_FILE)
      const temporary = `${target}.${process.pid}.tmp`
      try {
        mkdirSync(this.dir, { recursive: true })
        await writeFile(temporary, JSON.stringify(file))
        await rename(temporary, target)
      } catch (error) {
        console.warn('[plugin-runtime] session projection cache not written:', error)
      }
    }
  }
}

/** 插件的缓存目录由宿主给出（crates/plugin-host/src/data_dir.rs）。 */
export interface ProjectionCachePort {
  pluginOf(ctx: Context): string | undefined
  cacheDirOf(plugin: string): string
}

function lifecycleMatches(row: Row, header: SessionLogHeader): boolean {
  return row.identity.createdAt === header.createdAt && row.identity.cwd === (header.cwd ?? null) && row.identity.isSeeded === header.isSeeded
}

export function sessionProjectionCacheService(projections: ProjectionRuntime, port: ProjectionCachePort): new (ctx: Context) => Service {
  const caches = new Map<string, PluginCache>()
  const cacheOf = (ctx: Context): PluginCache => {
    const plugin = port.pluginOf(ctx)
    if (plugin === undefined) throw new Error('ctx.sessionProjectionCache belongs to a plugin; use the plugin\'s ctx, not agent.ctx')
    let cache = caches.get(plugin)
    if (cache === undefined) {
      cache = PluginCache.load(port.cacheDirOf(plugin))
      caches.set(plugin, cache)
    }
    return cache
  }

  return class Cache extends Service implements SessionProjectionCache {
    constructor(ctx: Context) {
      super(ctx, 'sessionProjectionCache')
    }

    cachedSnapshot(header: SessionLogHeader, keys?: readonly string[]): ProjectionSnapshot | undefined {
      const row = cacheOf(this.ctx).rows.get(header.id)
      if (row === undefined || !lifecycleMatches(row, header)) return undefined
      const values = projections.viewCheckpoint(row.checkpoint, keys)
      const served = Object.keys(values)
      if (served.length === 0) return undefined
      // 给出的各项都至少折到这里（同 0.12：取最低的水位）
      return { asOfSeq: Math.min(...served.map((key) => row.checkpoint[key]!.seq)), values }
    }

    cachedPredecessorTitle(): ProjectionSnapshot | undefined {
      // 0.12 给前一代会话格式的标题兜底；FtAi 只有 v4 一种格式
      return undefined
    }

    coldSnapshot(header: SessionLogHeader, inheritedEventCount: number, events: readonly SessionEvent[]): ProjectionSnapshot {
      const cache = cacheOf(this.ctx)
      const identity: Identity = { createdAt: header.createdAt, cwd: header.cwd ?? null, isSeeded: header.isSeeded, inheritedEventCount }
      const cached = cache.rows.get(header.id)
      const usable = cached !== undefined && lifecycleMatches(cached, header) && cached.identity.inheritedEventCount === inheritedEventCount
      // 缓存的行只要不超过给的日志就从它续折；超过（日志被截短）的 restore 当作不可用、从头折
      const restored = projections.restore(usable ? cached.checkpoint : {}, events, 0, header, inheritedEventCount)
      cache.put(header.id, { identity, checkpoint: restored.checkpoint })
      return restored.snapshot
    }
  }
}
