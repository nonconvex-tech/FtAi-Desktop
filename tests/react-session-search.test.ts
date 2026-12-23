import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createSessionSearch } from '@/stores/react/session-search'
import type { SessionService } from '@/services/session.service'
import type { SessionSearchResult } from '@/types/host/session-search'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

const hit = (sessionId: string) => ({ sessionId, matchKind: 'content' as const, scattered: false, snippet: 'x', role: 'user' as const, messageSeq: 1 })

function fixture() {
  const requests: { query: string; signal: AbortSignal; answer: (result: SessionSearchResult) => void; finish: () => void }[] = []
  const service: Pick<SessionService, 'search'> = {
    search: (query, onResult, signal) => new Promise(resolve => { requests.push({ query, signal, answer: onResult, finish: resolve }) }),
  }
  const search = createSessionSearch(service)
  return { search, requests, state: () => search.store.getState() }
}

it('停止输入才搜一次；换词后旧结果仍记在旧词名下，晚到的不覆盖新的', () => {
  const f = fixture()
  f.search.search('茅'); f.search.search('茅台')
  vi.runOnlyPendingTimers()
  expect(f.requests.map(request => request.query)).toEqual(['茅台'])
  f.requests[0]!.answer({ hits: [hit('a')], indexing: false })
  expect(f.state()).toEqual({ hits: [hit('a')], query: '茅台', indexing: false })

  f.search.search('茅台 营收')
  expect(f.state()).toEqual({ hits: [hit('a')], query: '茅台', indexing: false })
  expect(f.requests[0]!.signal.aborted).toBe(true)
  vi.runOnlyPendingTimers()
  f.requests[0]!.answer({ hits: [hit('late')], indexing: false })
  expect(f.state().query).toBe('茅台')
  f.requests[1]!.answer({ hits: [hit('b')], indexing: false })
  // 远程设备的结果随后并进来
  f.requests[1]!.answer({ hits: [hit('b'), hit('remote')], indexing: false })
  expect(f.state()).toEqual({ hits: [hit('b'), hit('remote')], query: '茅台 营收', indexing: false })
})

it('同一个词不重搜；清空后结果一起清掉，在途的作废', () => {
  const f = fixture()
  f.search.search('茅台'); vi.runOnlyPendingTimers()
  f.search.search('茅台'); vi.runOnlyPendingTimers()
  expect(f.requests).toHaveLength(1)
  f.search.search('')
  f.requests[0]!.answer({ hits: [hit('a')], indexing: true })
  expect(f.state()).toEqual({ hits: [], query: '', indexing: false })
})

it('首次建索引期间用同样的词接着搜，建完就停', async () => {
  const f = fixture()
  f.search.search('茅台'); vi.runOnlyPendingTimers()
  f.requests[0]!.answer({ hits: [], indexing: true }); f.requests[0]!.finish()
  expect(f.state().indexing).toBe(true)
  await vi.runOnlyPendingTimersAsync()
  expect(f.requests).toHaveLength(2)
  f.requests[1]!.answer({ hits: [hit('a')], indexing: false }); f.requests[1]!.finish()
  await vi.runOnlyPendingTimersAsync()
  expect(f.requests).toHaveLength(2)
  expect(f.state()).toEqual({ hits: [hit('a')], query: '茅台', indexing: false })
})

it('撤下后不再搜', () => {
  const f = fixture()
  f.search.search('茅台')
  f.search.dispose()
  vi.runAllTimers()
  f.search.search('营收')
  vi.runAllTimers()
  expect(f.requests).toHaveLength(0)
})
