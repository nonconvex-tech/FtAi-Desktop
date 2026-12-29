import { describe, expect, it, vi } from 'vitest'
import { activity, createRuntime, firstOf, gitStatus, panelDrag, panelShown, projectHasTickets, RETRY_DELAYS, sourceLabel, sourcePlace, splitFeeds, withOffers, type HostPort } from '../src/client/react/runtime.ts'
import type { Snapshot, TicketView } from '../src/types.ts'

const view = (id: string, status: TicketView['status']) => ({ id, status }) as TicketView
const snapshot = (tickets: TicketView[]): Snapshot => ({ tickets, chat: { sessionId: 'main', used: true, damaged: null, options: null, memory: '' }, setup: { repos: [], hosts: [], platforms: {}, reposPending: false, feeds: [], settings: { mode: 'observe', repos: [], feeds: {}, feedOptions: {}, evalModel: null, execModel: null }, mode: 'observe', running: true, lookback: null, review: null } })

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

  it('分批列出：取前几件，跨日期时仍按日期分组', () => {
    const group = (day: number, ...ids: string[]) => ({ day, tickets: ids.map(id => view(id, 'done')) })
    const groups = [group(2, 'a', 'b'), group(1, 'c', 'd')]
    expect(firstOf(groups, 2)).toEqual([group(2, 'a', 'b')])
    expect(firstOf(groups, 3)).toEqual([group(2, 'a', 'b'), group(1, 'c')])
    expect(firstOf(groups, 50)).toEqual(groups)
  })

  it('移除项目：有它的事项或查不准时提醒，确定没有时不提醒', () => {
    const inRepo = snapshot([{ ...view('a', 'done'), repo: '/a' }])
    expect(projectHasTickets(inRepo, '/a')).toBe(true)
    expect(projectHasTickets(inRepo, '/b')).toBe(false)
    expect(projectHasTickets(null, '/b')).toBe(true)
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

describe('打开事项', () => {
  function bound() {
    const changed = vi.fn(), runtime = createRuntime(changed)
    let push!: (value: Snapshot) => void
    runtime.bindHost({ watch: (update: (value: Snapshot) => void) => { push = update; return () => {} } } as unknown as HostPort)
    return { changed, runtime, push: (value: Snapshot) => push(value) }
  }

  it('页面托管打开着的事项的会话；没打开、还没有会话、会话刚建好没开始或事项没了时是主对话', () => {
    const { changed, runtime, push } = bound()
    push(snapshot([{ ...view('a', 'waiting'), sessionId: 's-a' }, { ...view('b', 'suggested'), sessionId: null }]))
    expect(runtime.session()).toBe('main')
    changed.mockClear()
    runtime.select('a')
    expect(changed).toHaveBeenCalled()
    expect(runtime.session()).toBe('s-a')
    runtime.select('b')
    expect(runtime.session()).toBe('main')
    push(snapshot([{ ...view('b', 'queued'), sessionId: 's-b', awaitingBrief: true }]))
    expect(runtime.session()).toBe('main')
    push(snapshot([{ ...view('b', 'running'), sessionId: 's-b' }]))
    expect(runtime.session()).toBe('s-b')
    push(snapshot([]))
    expect(runtime.session()).toBe('main')
  })

  it('换一件时只报最后停在哪件，不另报离开', async () => {
    const seen: (string | null)[] = [], runtime = createRuntime()
    runtime.bindHost({ watch: () => () => {}, viewing: async (id: string | null) => { seen.push(id) } } as unknown as HostPort)
    runtime.watch(null)
    runtime.watch('b')
    await expect.poll(() => seen).toEqual(['b'])
    runtime.watch(null)
    await expect.poll(() => seen).toEqual(['b', null])
  })

  it('上一次还没报完时换了几件：报完再报最新的一件', async () => {
    const seen: (string | null)[] = [], runtime = createRuntime()
    let release!: () => void
    const first = new Promise<void>(resolve => { release = resolve })
    runtime.bindHost({ watch: () => () => {}, viewing: async (id: string | null) => { seen.push(id); if (id === 'a') await first } } as unknown as HostPort)
    runtime.watch('a')
    await expect.poll(() => seen).toEqual(['a'])
    runtime.watch(null)
    runtime.watch('b')
    expect(seen).toEqual(['a'])
    release()
    await expect.poll(() => seen).toEqual(['a', 'b'])
  })

  it('每次打开都从小窗开始', () => {
    const { runtime } = bound()
    runtime.select('a')
    runtime.enlarge(true)
    runtime.select('b')
    expect(runtime.getSnapshot().enlarged).toBe(false)
  })

  it('填话时关上事项回到主对话，填好就清掉', () => {
    const { runtime } = bound()
    runtime.select('a')
    runtime.showChat('提醒我流水线报错', ['/a.png'])
    expect(runtime.getSnapshot()).toMatchObject({ selected: null, prefill: { text: '提醒我流水线报错', paths: ['/a.png'] } })
    runtime.prefilled()
    expect(runtime.getSnapshot().prefill).toBeNull()
  })

  it('页内再点导航栏图标关上事项；从别处打开页面不动它', () => {
    const { runtime } = bound()
    runtime.select('t1')
    runtime.reopen()
    expect(runtime.getSnapshot().selected).toBe('t1')
    const unmount = runtime.mountView()
    runtime.reopen()
    expect(runtime.getSnapshot().selected).toBeNull()
    unmount()
  })

  it('面板拖过头：太窄收起、太宽铺满，其余夹进范围；打开事项时让出对话', () => {
    // 页宽 1000：最宽 648，对话剩不到 160 才铺满
    expect([159, 160, 500, 700, 840, 841].map(size => panelDrag(size, 1000))).toEqual(['closed', 320, 500, 648, 648, 'full'])
    const runtime = createRuntime()
    runtime.setFull(true)
    runtime.select('t1')
    expect(runtime.getSnapshot()).toMatchObject({ full: false, panel: true, selected: 't1' })
  })

  it('右侧面板：够宽时默认开，正在选来源时先收着；用户开合过的听用户的，直到宽窄变了', () => {
    const { runtime } = bound()
    const shown = () => panelShown(runtime.getSnapshot())
    expect(shown()).toBe(true)
    runtime.setChoosing(true)
    expect(shown()).toBe(false)
    runtime.togglePanel()
    expect(shown()).toBe(true)
    runtime.setWide(false)
    expect(shown()).toBe(false)
    runtime.setChoosing(false)
    runtime.togglePanel()
    expect(shown()).toBe(true)
    // 窄的时候面板盖在对话上：打开事项时收起，之后还能再打开看详情；够宽时不动
    runtime.select('t1')
    expect(shown()).toBe(false)
    runtime.togglePanel()
    expect(shown()).toBe(true)
    runtime.setWide(true)
    runtime.togglePanel()
    runtime.togglePanel()
    runtime.select('t2')
    expect(shown()).toBe(true)
  })
})

describe('活动列表', () => {
  const HOUR = 3_600_000, now = new Date(2026, 11, 28, 12).getTime()
  const item = (id: string, status: TicketView['status'], ago: number, extra: Partial<TicketView> = {}) =>
    ({ id, status, title: id, judgment: '', activeAt: now - ago, origin: null, ...extra }) as TicketView
  const ids = (groups: { tickets: TicketView[] }[]) => groups.map(group => group.tickets.map(ticket => ticket.id))

  it('按最后互动的日期从新到旧分组；7 天没互动的不列，正在处理的除外；已处理的单独一份', () => {
    const list = [item('old-run', 'running', 9 * 24 * HOUR), item('yesterday', 'ready', 24 * HOUR), item('late', 'waiting', 2 * HOUR), item('now', 'suggested', HOUR),
      item('stale', 'waiting', 8 * 24 * HOUR), item('gone', 'dismissed', HOUR), item('done', 'done', 40 * 24 * HOUR)]
    const { open, handled } = activity(list, '', now)
    expect(ids(open)).toEqual([['now', 'late'], ['yesterday'], ['old-run']])
    expect(ids(handled)).toEqual([['gone'], ['done']])
  })

  it('搜索不限时间，标题、起因的人、现状与打算都找，不分大小写', () => {
    const origin = { source: 'git', author: 'Alice', title: 'thread', at: 0 } as TicketView['origin']
    const list = [item('a', 'waiting', 30 * 24 * HOUR, { origin }), item('b', 'done', HOUR, { judgment: 'Rerun the FLAKY job' }), item('c', 'ready', HOUR, { subtitle: '等你确认合并' })]
    expect(ids(activity(list, ' alice ', now).open)).toEqual([['a']])
    expect(ids(activity(list, 'flaky', now).handled)).toEqual([['b']])
    expect(ids(activity(list, '确认', now).open)).toEqual([['c']])
  })

  const m = { t: (key: string) => key, locale: () => 'zh-CN' }
  it('移除了的自定义来源不显示 id', () => {
    expect(sourceLabel('inbox-gone', snapshot([]).setup, m)).toBe('settings.customSource')
    expect(sourceLabel('chat', snapshot([]).setup, m)).toBe('chat')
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

describe('事项从哪来', () => {
  const at = (source: string, title: string, ref?: string) => sourcePlace({ source, title, git: ref ? { ref, target: 'mr', kind: 'todo' } : null } as NonNullable<TicketView['origin']>, '来源名')

  it('写群名、姓名或 Git 的项目与编号；没有标题、一行放不下、认不出编号时写来源名', () => {
    expect(at('wecom', 'Demo 茶水间')).toBe('Demo 茶水间')
    expect(at('git', 'group/demo !97 feat: long title', 'group/sub/demo!97')).toBe('demo !97')
    expect(at('git', 'group/demo CI run failed')).toBe('来源名')
    expect(at('inbox-a', ' ')).toBe('来源名')
    expect(at('inbox-a', '字'.repeat(17))).toBe('字'.repeat(17))
    expect(at('inbox-a', '字'.repeat(18))).toBe('来源名')
  })
})
