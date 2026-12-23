import { describe, expect, it, vi } from 'vitest'
import { createRuntime, RETRY_DELAYS, ticketSections, visibleTickets, withOffers, type HostPort } from '../src/client/react/runtime.ts'
import type { Snapshot, TicketView } from '../src/types.ts'

const view = (id: string, status: TicketView['status']) => ({ id, status }) as TicketView
const snapshot = (tickets: TicketView[]): Snapshot => ({ tickets, setup: { repos: [], hosts: [], feeds: [], mode: 'observe', running: true, today: { read: 0, picked: 0 }, lookback: false } })

describe('界面运行时', () => {
  it('状态流失败先自动重试，都失败了才给手动重试；旧订阅不再覆盖新状态', () => {
    vi.useFakeTimers()
    const runtime = createRuntime()
    let push!: (value: Snapshot) => void, fail!: () => void
    runtime.bindHost({ watch(update, failed) { push = update; fail = failed; return () => {} } } as HostPort)
    const old = push
    for (const delay of RETRY_DELAYS) {
      fail()
      expect(runtime.getSnapshot().retryWatch).toBeNull()
      vi.advanceTimersByTime(delay)
    }
    fail()
    runtime.getSnapshot().retryWatch!()
    vi.useRealTimers()
    const current = snapshot([view('a', 'queued')])
    push(current)
    old(snapshot([]))
    expect(runtime.getSnapshot().snapshot).toBe(current)
    expect(runtime.getSnapshot().retryWatch).toBeNull()
  })

  it('状态变了通知订阅者；旧代的解绑不撤新代', () => {
    const changed = vi.fn()
    const runtime = createRuntime(changed)
    let push!: (value: Snapshot) => void
    const stop = vi.fn()
    const port = { watch: (update: (value: Snapshot) => void) => { push = update; return stop } } as unknown as HostPort
    const unbind = runtime.bindHost(port)
    push(snapshot([view('a', 'waiting'), view('b', 'ready'), view('c', 'running'), view('d', 'suggested'), view('e', 'blocked')]))
    expect(changed).toHaveBeenCalled()
    const second = { watch: () => () => {} } as unknown as HostPort
    const unbindSecond = runtime.bindHost(second)
    unbind()
    expect(stop).toHaveBeenCalled()
    expect(runtime.getSnapshot().host).toBe(second)
    unbindSecond()
    expect(runtime.getSnapshot()).toMatchObject({ host: null, snapshot: null })
  })
})

describe('选中的工单', () => {
  it('页面托管选中工单的会话；建议与清单里没有的工单不托管，选中或清单变了都通知', () => {
    const changed = vi.fn()
    const runtime = createRuntime(changed)
    let push!: (value: Snapshot) => void
    runtime.bindHost({ watch: (update: (value: Snapshot) => void) => { push = update; return () => {} } } as unknown as HostPort)
    push(snapshot([{ ...view('a', 'waiting'), sessionId: 's-a' }, { ...view('b', 'suggested'), sessionId: null }]))
    expect(runtime.session()).toBeNull()
    changed.mockClear()
    runtime.select('a')
    expect(changed).toHaveBeenCalled()
    expect(runtime.session()).toBe('s-a')
    runtime.select('b')
    expect(runtime.session()).toBeNull()
    // 点了「执行」：会话建好后推来的清单带上会话，页面跟着托管它
    push(snapshot([{ ...view('b', 'queued'), sessionId: 's-b' }]))
    expect(runtime.session()).toBe('s-b')
    push(snapshot([]))
    expect(runtime.session()).toBeNull()
  })

  it('已完成默认收起，各段可以来回折叠', () => {
    const runtime = createRuntime()
    expect(runtime.getSnapshot().closed).toEqual({ needsMe: false, running: false, ended: true })
    runtime.toggleSection('ended')
    runtime.toggleSection('running')
    expect(runtime.getSnapshot().closed).toEqual({ needsMe: false, running: true, ended: false })
  })

  it('页内再点导航栏图标回到默认页；从别处打开页面不动选中', () => {
    const runtime = createRuntime()
    runtime.select('t1')
    runtime.reopen()
    expect(runtime.getSnapshot().selected).toBe('t1')
    const unmount = runtime.mountView()
    runtime.reopen()
    expect(runtime.getSnapshot().selected).toBeNull()
    unmount()
  })
})

describe('列表与搜索', () => {
  const ticket = (id: string, source: 'chat' | 'git', title: string, author: string, judgment = '') =>
    ({ id, status: 'waiting', title, judgment, updatedAt: 0, reportedAt: null, endedAt: null, origin: { source, author, title: 'thread', at: 0 } }) as TicketView
  const list = [ticket('a', 'chat', 'Draft a reply', 'Alice'), ticket('b', 'git', 'Fix pipeline', 'Bob', 'Rerun the flaky job')]

  it('搜索标题、起因的人与评估的打算，不分大小写', () => {
    expect(visibleTickets(list, 'alice').map(item => item.id)).toEqual(['a'])
    expect(visibleTickets(list, ' FLAKY ').map(item => item.id)).toEqual(['b'])
    expect(visibleTickets(list, '').map(item => item.id)).toEqual(['a', 'b'])
  })

  it('分三段：等你确认（含建议）、处理中、已完成；前两段从新到旧，已完成按结束时间', () => {
    const at = (id: string, status: TicketView['status'], updatedAt: number, extra: Partial<TicketView> = {}) => ({ ...ticket(id, 'chat', id, 'x'), status, updatedAt, ...extra }) as TicketView
    const sections = ticketSections([at('run', 'running', 9), at('queue', 'queued', 4), at('old', 'waiting', 1), at('sug', 'suggested', 5), at('new', 'ready', 2, { reportedAt: 8 }),
      at('e1', 'done', 0, { endedAt: 3 }), at('e2', 'dismissed', 0, { endedAt: 7 })])
    expect(sections.needsMe.map(item => item.id)).toEqual(['new', 'sug', 'old'])
    expect(sections.running.map(item => item.id)).toEqual(['run', 'queue'])
    expect(sections.ended.map(item => item.id)).toEqual(['e2', 'e1'])
  })

  it('从通知或标题栏选中时，被搜索藏起来的清掉搜索词、所在的段展开；在左栏点行不动', () => {
    const runtime = createRuntime()
    let push!: (value: Snapshot) => void
    runtime.bindHost({ watch: (update: (value: Snapshot) => void) => { push = update; return () => {} } } as unknown as HostPort)
    push(snapshot([...list, { ...ticket('c', 'chat', 'Old', 'Carol'), status: 'done' }]))
    runtime.setSearch('pipeline')
    runtime.select('a')
    expect(runtime.getSnapshot()).toMatchObject({ selected: 'a', search: 'pipeline', closed: { ended: true } })
    runtime.select('c', true)
    expect(runtime.getSnapshot()).toMatchObject({ selected: 'c', search: '', closed: { ended: false } })
  })

  it('没开启过的来源补成不可用的一行；已注册的以注册的为准，状态没到时不补', () => {
    const offer = (id: string) => ({ id, feature: id, name: { 'zh-CN': id, 'en-US': id } })
    const feed = { id: 'a', name: 'A', builtin: false, enabled: true, available: true, provider: null, options: [], error: null, inbox: null }
    const setup = { ...snapshot([]).setup, feeds: [feed] }
    const rows = withOffers(setup, [offer('a'), offer('b')])
    expect(rows[0]).toBe(feed)
    expect(rows.slice(1)).toMatchObject([{ id: 'b', available: false, enabled: false }])
    expect(withOffers(undefined, [offer('b')])).toEqual([])
  })
})
