import { describe, expect, it, vi } from 'vitest'
import { activityLog, createRuntime, gitStatus, RETRY_DELAYS, sourceLabel, ticketSections, visibleTickets, splitFeeds, withOffers, type HostPort } from '../src/client/react/runtime.ts'
import type { Snapshot, TicketView } from '../src/types.ts'

const view = (id: string, status: TicketView['status']) => ({ id, status }) as TicketView
const snapshot = (tickets: TicketView[]): Snapshot => ({ tickets, setup: { repos: [], hosts: [], platforms: {}, reposPending: false, feeds: [], settings: { mode: 'observe', repos: [], feeds: {}, feedOptions: {}, evalModel: null, execModel: null }, mode: 'observe', running: true, today: { read: 0, lastAt: null, picked: 0 }, idle: false, lookback: null } })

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

  it('分三段：新进展（含建议）、处理中、已完成；前两段从新到旧，已完成按结束时间', () => {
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

  it('移除了的自定义来源不显示 id', () => {
    const m = { t: (key: string) => key, locale: () => 'zh-CN' }
    expect(sourceLabel('inbox-gone', snapshot([]).setup, m)).toBe('settings.customSource')
    expect(sourceLabel('chat', snapshot([]).setup, m)).toBe('chat')
  })

  it('日志只列做好的与完成的、今天读了多少、开着的来源何时开始关注，从新到旧，超过 7 天的不列', () => {
    const day = 86_400_000, now = 100 * day
    const at = (id: string, status: TicketView['status'], extra: Partial<TicketView> = {}) => ({ ...ticket(id, 'chat', id, 'x'), status, ...extra }) as TicketView
    const feed = { id: 'a', name: 'A', builtin: false, enabled: true, available: true, provider: null, options: [], error: null, inbox: null }
    const entries = activityLog([
      at('new', 'running', { log: { at: now - 5, text: '改好了' } }), at('old-ready', 'ready', { reportedAt: now - 4 }), at('old-done', 'done', { endedAt: now - 3 }),
      at('ask', 'waiting', { reportedAt: now }), at('stuck', 'blocked', { reportedAt: now }), at('no', 'dismissed', { endedAt: now }), at('sug', 'suggested'),
      at('stale', 'done', { endedAt: now - 8 * day }),
    ], { today: { read: 3, lastAt: now - 2, picked: 0 }, feeds: [{ ...feed, enabledAt: now - 1 }, { ...feed, id: 'b' }, { ...feed, id: 'c', enabled: false, enabledAt: now }] }, now)
    expect(entries.map(entry => entry.kind === 'ticket' ? entry.text : entry.kind)).toEqual(['started', 'read', 'old-done', 'old-ready', '改好了'])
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

  it('插件来源有开关项才算添加；固定的与自定义的始终列出；插件不在又没处开启的不给添加', () => {
    const name = { 'zh-CN': 'x', 'en-US': 'x' }
    const feed = (id: string, extra = {}) => ({ id, name: id, builtin: false, enabled: false, available: true, provider: null, options: [], error: null, inbox: null, ...extra })
    const custom = { description: null, folder: '/x', command: null, intervalMinutes: 5 }
    const feeds = [feed('pinned'), feed('off'), feed('fresh'), feed('offered', { available: false }), feed('gone', { available: false }), feed('inbox-a', { inbox: custom })]
    const { added, addable } = splitFeeds(feeds, [{ id: 'pinned', feature: 'p', name, pinned: true }, { id: 'offered', feature: 'o', name }], { off: false })
    expect(added.map(item => item.id)).toEqual(['pinned', 'off', 'inbox-a'])
    expect(addable.map(item => item.id)).toEqual(['fresh', 'offered'])
    // 固定的在前，其余按添加（开关项）的先后，还没记下的最后
    const order = splitFeeds([feed('inbox-new', { inbox: custom }), feed('off'), feed('inbox-a', { inbox: custom }), feed('pinned')], [{ id: 'pinned', feature: 'p', name, pinned: true }], { 'inbox-a': true, off: false })
    expect(order.added.map(item => item.id)).toEqual(['pinned', 'inbox-a', 'off', 'inbox-new'])
  })
})

describe('Git 来源的连接状态', () => {
  const host = (name: string, account: string | null) => ({ host: name, platform: null, account, source: null, cliLogin: false, error: account ? null : 'unreachable' as const })

  it('有一个连上就算连上；没有连上的、还有没结果的是连接中；都没连上才算失败', () => {
    expect(gitStatus(['a', 'b'], [])).toBe('connecting')
    expect(gitStatus(['a', 'b'], [host('a', null)])).toBe('connecting')
    expect(gitStatus(['a', 'b'], [host('a', 'me')])).toBe('connected')
    expect(gitStatus(['a', 'b'], [host('a', null), host('b', 'me')])).toBe('connected')
    expect(gitStatus(['a', 'b'], [host('a', null), host('b', null)])).toBe('failed')
  })
})
