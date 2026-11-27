import { describe, expect, it, vi } from 'vitest'
import { createRuntime, describeSetup, sourceReady, visibleTickets, type HostPort } from '../src/client/react/runtime.ts'
import type { SetupView, Snapshot, TicketView } from '../src/types.ts'

const view = (id: string, status: TicketView['status']) => ({ id, status }) as TicketView
const snapshot = (tickets: TicketView[]): Snapshot => ({ tickets, setup: { repos: [], hosts: [], feeds: [], inbox: '/inbox', mode: 'observe' } })

describe('界面运行时', () => {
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

  it('已结束默认收起，分组可以来回折叠', () => {
    const runtime = createRuntime()
    expect([...runtime.getSnapshot().collapsed]).toEqual(['ended'])
    runtime.toggleGroup('ended')
    runtime.toggleGroup('running')
    expect([...runtime.getSnapshot().collapsed]).toEqual(['running'])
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

describe('筛选与搜索', () => {
  const ticket = (id: string, source: 'chat' | 'git', title: string, author: string, judgment = '') =>
    ({ id, status: 'waiting', title, judgment, origin: { source, author, title: 'thread', at: 0 } }) as TicketView
  const list = [ticket('a', 'chat', 'Draft a reply', 'Alice'), ticket('b', 'git', 'Fix pipeline', 'Bob', 'Rerun the flaky job')]

  it('按分组与来源筛选，搜索标题、起因的人与「我会做」，不分大小写', () => {
    const all = { group: 'all', source: 'all' } as const
    expect(visibleTickets(list, { ...all, source: 'git' }, '').map(item => item.id)).toEqual(['b'])
    expect(visibleTickets(list, all, 'alice').map(item => item.id)).toEqual(['a'])
    expect(visibleTickets(list, all, ' FLAKY ').map(item => item.id)).toEqual(['b'])
    expect(visibleTickets(list, { ...all, source: 'chat' }, 'flaky')).toEqual([])
    // 分组与来源叠加
    const more = [...list, { ...ticket('d', 'git', 'Suggest', 'Dan'), status: 'suggested' } as TicketView]
    expect(visibleTickets(more, { group: 'needsMe', source: 'git' }, '').map(item => item.id)).toEqual(['b'])
    expect(visibleTickets(more, { group: 'suggested', source: 'all' }, '').map(item => item.id)).toEqual(['d'])
  })

  it('从通知或标题栏选中时，藏起来的工单清掉条件、展开它的分组；在左栏点行不动条件', () => {
    const runtime = createRuntime()
    let push!: (value: Snapshot) => void
    runtime.bindHost({ watch: (update: (value: Snapshot) => void) => { push = update; return () => {} } } as unknown as HostPort)
    push(snapshot([...list, { ...ticket('c', 'chat', 'Old', 'Carol'), status: 'done' }]))
    runtime.setFilter({ source: 'git' })
    runtime.setFilter({ group: 'needsMe' })
    runtime.setSearch('pipeline')
    runtime.select('a')
    expect(runtime.getSnapshot()).toMatchObject({ selected: 'a', filter: { group: 'needsMe', source: 'git' }, search: 'pipeline' })
    runtime.select('c', true)
    expect(runtime.getSnapshot()).toMatchObject({ selected: 'c', filter: { group: 'all', source: 'all' }, search: '' })
    expect(runtime.getSnapshot().collapsed.has('ended')).toBe(false)
  })
})

describe('配置状态', () => {
  const feed = (id: string, enabled = true, available = true) => ({ id, name: id, builtin: id === 'inbox' || id === 'git', enabled, available, provider: null, options: [] })
  const base: SetupView = { repos: [], hosts: [], feeds: [feed('git'), feed('inbox', false)], inbox: '/inbox', mode: 'observe' }
  const ok = { host: 'gitlab.com', account: 'me', platform: 'gitlab' as const, source: 'token' as const, error: null }
  const expired = { ...ok, account: null, source: null, error: 'unauthorized' as const }
  const t = (key: string, values?: Record<string, unknown>) => values ? `${key} ${JSON.stringify(values)}` : key
  const n = String

  it('有一个连接正常的 Git 地址，或别的来源在并开着，就算能用', () => {
    expect(sourceReady(base)).toBe(false)
    expect(sourceReady({ ...base, repos: ['a'], hosts: [expired] })).toBe(false)
    expect(sourceReady({ ...base, repos: ['a'], hosts: [expired, ok] })).toBe(true)
    expect(sourceReady({ ...base, repos: ['a'], hosts: [ok], feeds: [feed('git', false)] })).toBe(false)
    expect(sourceReady({ ...base, feeds: [feed('inbox')] })).toBe(true)
    expect(sourceReady({ ...base, feeds: [feed('mail')] })).toBe(true)
    // 提供它的插件关着（记得但不在）时不算，即使开关记着开
    expect(sourceReady({ ...base, feeds: [feed('mail', true, false)] })).toBe(false)
  })

  it('连不上的地址提示出来，没选仓库时是未配置', () => {
    expect(describeSetup(base, t, n).git.tone).toBe('off')
    expect(describeSetup({ ...base, repos: ['a'], hosts: [ok] }, t, n).git.tone).toBe('ok')
    expect(describeSetup({ ...base, repos: ['a'], hosts: [ok], feeds: [] }, t, n).git.tone).toBe('off')
    const broken = describeSetup({ ...base, repos: ['a'], hosts: [ok, { ...expired, host: 'git.example.com' }] }, t, n).git
    expect(broken.tone).toBe('warn')
    expect(broken.text).toContain('git.example.com')
  })
})
