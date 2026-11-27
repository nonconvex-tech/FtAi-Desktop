// @vitest-environment jsdom
// 画中画：核心从功能注册表读插件给的画面源（`FeatureDefinition.viewSource`），登记进画中画核心。
//
// 「插件契约」（插件停用时随注册撤销）与场景「定时任务等无人值守的轮次操控电脑：不弹画中画」
// （核心按内置浏览器那一路的规则判断，插件给的卡片不带轮次，按会话最近一轮判）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentViewCard as SdkAgentViewCard, AgentViewSource as SdkAgentViewSource, FeatureDefinition } from '@ftai/plugin-sdk/features'
import { latestTurnScheduled, type AgentViewCard, type AgentViewSource } from '@/lib/agent-view/agent-view-source'
import { createAgentView } from '@/stores/react/agent-view'
import { connectFeatureViewSources } from '@/stores/react/agent-view-features'
import { createFeatureRegistry } from '@/stores/react/features'
import type { Message } from '@/types'
import type { PersistenceService } from '@/types/persistence'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

const feature = (id: string, patch: Partial<FeatureDefinition> = {}): FeatureDefinition => ({ id, name: () => id, description: () => id, ...patch })

/** 插件给的画面源：按会话存卡片，推的时候整组给。 */
function pluginSource() {
  const cards = new Map<string, SdkAgentViewCard[]>()
  const listeners = new Map<string, Set<(cards: readonly SdkAgentViewCard[]) => void>>()
  const source: SdkAgentViewSource = {
    watch: vi.fn((sessionId: string, listener: (cards: readonly SdkAgentViewCard[]) => void) => {
      let set = listeners.get(sessionId); if (!set) listeners.set(sessionId, set = new Set())
      set.add(listener); listener(cards.get(sessionId) ?? [])
      return () => { set!.delete(listener) }
    }),
  }
  const card = (id: string, patch: Partial<SdkAgentViewCard> = {}): SdkAgentViewCard => ({
    id, label: '文本编辑', aspect: 4 / 3, activeAt: 1, done: false, cursor: { x: 0.5, y: 0.5, pulse: 0 },
    mount: vi.fn(() => vi.fn()), focus: vi.fn(), ...patch,
  })
  return {
    source,
    card,
    put(sessionId: string, next: SdkAgentViewCard[]) { cards.set(sessionId, next); for (const listener of [...(listeners.get(sessionId) ?? [])]) listener(next) },
    listeners: (sessionId: string) => listeners.get(sessionId)?.size ?? 0,
  }
}

/** 记下登记与撤销的假核心。 */
function fakeAgentView() {
  const added: AgentViewSource[] = []
  const removed: AgentViewSource[] = []
  return {
    added, removed,
    agentView: { addSource: vi.fn((source: AgentViewSource) => { added.push(source); return () => { removed.push(source) } }) },
  }
}

/** 经登记进核心的那个画面源订阅一个会话，交回每次推来的卡片组。 */
function watchThrough(source: AgentViewSource, sessionId: string) {
  const pushes: (readonly AgentViewCard[])[] = []
  const stop = source.watch(sessionId, cards => pushes.push(cards))
  return { pushes, stop, latest: () => pushes.at(-1) ?? [] }
}

describe('插件给的画面源登记进画中画核心', () => {
  it('注册了带 viewSource 的功能：登记一次；没有 viewSource 的功能不登记', () => {
    const registry = createFeatureRegistry()
    const plugin = pluginSource()
    const core = fakeAgentView()
    cleanup.push(connectFeatureViewSources(registry, core.agentView, () => false))

    registry.register(feature('plain'))
    expect(core.added).toHaveLength(0)
    registry.register(feature('computer-use', { viewSource: plugin.source }))
    registry.register(feature('other'))

    expect(core.added).toHaveLength(1)
  })

  it('已经注册着的功能在开始同步时就登记', () => {
    const registry = createFeatureRegistry()
    const plugin = pluginSource()
    registry.register(feature('computer-use', { viewSource: plugin.source }))
    const core = fakeAgentView()

    cleanup.push(connectFeatureViewSources(registry, core.agentView, () => false))

    expect(core.added).toHaveLength(1)
  })

  it('功能撤销（插件停用、卸载）：随之从核心撤销', () => {
    const registry = createFeatureRegistry()
    const plugin = pluginSource()
    const core = fakeAgentView()
    cleanup.push(connectFeatureViewSources(registry, core.agentView, () => false))
    const revoke = registry.register(feature('computer-use', { viewSource: plugin.source }))

    revoke()

    expect(core.removed).toEqual(core.added)
  })

  it('热替换（撤销后重新注册）：旧的撤销、新的登记，核心里始终只有一个', () => {
    const registry = createFeatureRegistry()
    const core = fakeAgentView()
    cleanup.push(connectFeatureViewSources(registry, core.agentView, () => false))
    const first = pluginSource(), second = pluginSource()
    const revoke = registry.register(feature('computer-use', { viewSource: first.source }))

    revoke()
    registry.register(feature('computer-use', { viewSource: second.source }))

    expect(core.added).toHaveLength(2)
    expect(core.removed).toEqual([core.added[0]])
  })

  it('注册表别的变化（别的功能增减）不重复登记', () => {
    const registry = createFeatureRegistry()
    const plugin = pluginSource()
    const core = fakeAgentView()
    cleanup.push(connectFeatureViewSources(registry, core.agentView, () => false))
    registry.register(feature('computer-use', { viewSource: plugin.source }))

    const revokeOther = registry.register(feature('other'))
    revokeOther()
    registry.invalidate()

    expect(core.added).toHaveLength(1)
    expect(core.removed).toHaveLength(0)
  })

  it('停止同步：撤销全部已登记的画面源，之后的注册不再登记', () => {
    const registry = createFeatureRegistry()
    const core = fakeAgentView()
    const stop = connectFeatureViewSources(registry, core.agentView, () => false)
    registry.register(feature('computer-use', { viewSource: pluginSource().source }))

    stop()
    registry.register(feature('later', { viewSource: pluginSource().source }))

    expect(core.removed).toEqual(core.added)
    expect(core.added).toHaveLength(1)
  })

  it('插件推来的卡片原样经核心的画面源推出', () => {
    const registry = createFeatureRegistry()
    const plugin = pluginSource()
    const core = fakeAgentView()
    cleanup.push(connectFeatureViewSources(registry, core.agentView, () => false))
    registry.register(feature('computer-use', { viewSource: plugin.source }))
    const watched = watchThrough(core.added[0]!, 's')
    expect(watched.pushes, '订阅时同步推一次').toEqual([[]])

    // 核心用的就是 SDK 公开的卡片类型：运行时字段原样到达。
    const card: AgentViewCard = plugin.card('11')
    plugin.put('s', [card])

    expect(watched.latest()).toEqual([card])
    expect(Object.keys(watched.latest()[0]!).sort()).toEqual(['activeAt', 'aspect', 'cursor', 'done', 'focus', 'id', 'label', 'mount'])
    watched.stop()
    expect(plugin.listeners('s'), '取消订阅传到插件').toBe(0)
  })
})

describe('无人值守的轮次不弹画中画', () => {
  it('会话最近一轮由定时任务发起：插件的卡片当作空数组交给核心', () => {
    const registry = createFeatureRegistry()
    const plugin = pluginSource()
    const core = fakeAgentView()
    const unattended = vi.fn((sessionId: string) => sessionId === 'scheduled')
    cleanup.push(connectFeatureViewSources(registry, core.agentView, unattended))
    registry.register(feature('computer-use', { viewSource: plugin.source }))
    const scheduled = watchThrough(core.added[0]!, 'scheduled')
    const normal = watchThrough(core.added[0]!, 'normal')

    plugin.put('scheduled', [plugin.card('11')])
    plugin.put('normal', [plugin.card('21')])

    expect(scheduled.latest()).toEqual([])
    expect(normal.latest().map(card => card.id)).toEqual(['21'])
  })

  it('接上真的画中画核心：无人值守的会话没有卡片，普通会话照常出卡片', async () => {
    const values = new Map<string, unknown>()
    const persistence = {
      get: vi.fn(async (key: string, fallback: unknown) => values.has(key) ? values.get(key) : fallback),
      set: vi.fn(async (key: string, value: unknown) => { values.set(key, value) }),
    } as unknown as Pick<PersistenceService, 'get' | 'set'>
    const agentView = createAgentView(persistence)
    cleanup.push(() => agentView.dispose())
    await agentView.connect()
    const registry = createFeatureRegistry()
    const plugin = pluginSource()
    cleanup.push(connectFeatureViewSources(registry, agentView, sessionId => sessionId === 'scheduled'))
    registry.register(feature('computer-use', { viewSource: plugin.source }))

    agentView.setCurrentSession('scheduled')
    plugin.put('scheduled', [plugin.card('11')])
    await flush()
    expect(agentView.store.getState().cards, '定时任务的一轮不弹画中画').toHaveLength(0)

    agentView.setCurrentSession('normal')
    plugin.put('normal', [plugin.card('21')])
    await flush()
    expect(agentView.store.getState().cards.map(entry => entry.card.id)).toEqual(['21'])
  })
})

describe('会话最近一轮是不是由定时任务发起', () => {
  const message = (patch: Partial<Message>): Message => ({ id: patch.id ?? 'm', sessionId: 'a', role: 'assistant', content: '', createdAt: 1, ...patch })
  const scheduleNote = (turnId: string) => message({ id: `schedule-note:${turnId}`, role: 'system', turnId, systemNote: { kind: 'schedule', scheduleIds: ['daily'] } })

  it('最近一轮有定时任务的系统提示行：是', () => {
    expect(latestTurnScheduled([message({ id: 'u1', role: 'user', turnId: 'a:1' }), scheduleNote('a:2'), message({ id: 'r2', turnId: 'a:2' })])).toBe(true)
  })
  it('更早的一轮是定时任务、最近一轮不是：不是', () => {
    expect(latestTurnScheduled([scheduleNote('a:1'), message({ id: 'r1', turnId: 'a:1' }), message({ id: 'u2', role: 'user', turnId: 'a:2' })])).toBe(false)
  })
  it('最后几条消息没有轮次：按最后一条带轮次的消息算', () => {
    expect(latestTurnScheduled([scheduleNote('a:3'), message({ id: 'r3', turnId: 'a:3' }), message({ id: 'x' })])).toBe(true)
  })
  it('没有消息、或都没有轮次：不是', () => {
    expect(latestTurnScheduled([])).toBe(false)
    expect(latestTurnScheduled([message({ id: 'u1', role: 'user' })])).toBe(false)
  })
})
