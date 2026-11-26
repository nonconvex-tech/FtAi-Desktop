import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import type { SessionEvent, SessionLogHeader, SessionProjectionCache } from '@ftai/plugin-host-api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectionRuntime } from '../src/projections.ts'
import { sessionProjectionCacheService } from '../src/session-projection-cache.ts'

const header = (createdAt = 1): SessionLogHeader => ({ type: 'session', version: 4, id: 's1', createdAt, cwd: '/w', isSeeded: false, delegationDepth: 0 })
const event = (seq: number): SessionEvent => ({ type: 'turn/start', seq, time: seq, data: { turn: seq } }) as unknown as SessionEvent

/** 数 turn/start 的投影：折了几次 apply 记在 applied 里，看得出是续折还是从头折。 */
function counting(runtime: ProjectionRuntime) {
  const applied: number[] = []
  runtime.register({
    key: 'turns',
    stateVersion: 1,
    init: () => 0,
    apply: (state: number, item: SessionEvent) => {
      applied.push(item.seq)
      return item.type === 'turn/start' ? state + 1 : state
    },
    wire: { view: (state: number) => state },
  } as never)
  return applied
}

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

async function cacheFor(runtime: ProjectionRuntime, dir: string): Promise<SessionProjectionCache> {
  const root = new Context()
  await root.plugin(sessionProjectionCacheService(runtime, { pluginOf: () => 'consumer', cacheDirOf: () => dir }))
  return (root as unknown as { sessionProjectionCache: SessionProjectionCache }).sessionProjectionCache
}

describe('ctx.sessionProjectionCache', () => {
  it('folds a cold log, serves the cached view, and resumes from the cached rows next time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ftai-projcache-'))
    dirs.push(dir)
    const runtime = new ProjectionRuntime({ events: async () => [], follow: () => {} })
    const applied = counting(runtime)
    const cache = await cacheFor(runtime, dir)

    expect(cache.cachedSnapshot(header())).toBeUndefined()
    expect(cache.coldSnapshot(header(), 0, [event(0), event(1)])).toEqual({ asOfSeq: 1, values: { turns: 2 } })
    expect(cache.cachedSnapshot(header(), ['turns'])).toEqual({ asOfSeq: 1, values: { turns: 2 } })
    // 同一个 id 换了会话（建立时间不同）不用旧行
    expect(cache.cachedSnapshot(header(2))).toBeUndefined()

    applied.length = 0
    expect(cache.coldSnapshot(header(), 0, [event(0), event(1), event(2)])).toEqual({ asOfSeq: 2, values: { turns: 3 } })
    expect(applied).toEqual([2])
    // 日志比缓存的行短：从头折
    applied.length = 0
    expect(cache.coldSnapshot(header(), 0, [event(0)])).toEqual({ asOfSeq: 0, values: { turns: 1 } })
    expect(applied).toEqual([0])
    expect(cache.cachedPredecessorTitle(header())).toBeUndefined()

    // 写盘之后，新进程（新的服务实例）从文件读回
    await vi.waitFor(() => { expect(JSON.parse(readFileSync(join(dir, 'session-projections.json'), 'utf8')).sessions.s1.checkpoint.turns.seq).toBe(0) })
    const reloaded = await cacheFor(runtime, dir)
    expect(reloaded.cachedSnapshot(header())).toEqual({ asOfSeq: 0, values: { turns: 1 } })
  })
})
