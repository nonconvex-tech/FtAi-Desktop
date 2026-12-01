// @vitest-environment jsdom
/**
 * 托盘（菜单栏图标）菜单：核心把插件的块（`FeatureDefinition.trayMenu`）与「运行中」的对话同步给菜单服务，
 * 把主进程推回来的「点了某个普通项」转给对应插件的 `select`；会话项的文字「打开对话：<标题>」由核心按会话标题生成。
 *
 * 用真的应用（`createApplication`，服务换成夹具）、功能注册表与 `FeatureHost`；断言落在菜单服务的边界上：
 * `menu.syncTray(最近会话, { running, sections })` 的参数，以及夹具里 `onTraySectionItem` 事件推进来之后插件收到的调用。
 * 会话「正在跑一轮」按真实路径进入：宿主通知运行（`onSessionRunning`），核心跟随这一段运行，流结束即这一轮结束；
 * 「队列在跑」经 `watchQueue` 推来；侧聊在跑算到它的主对话头上（都与侧栏转圈同一口径）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FeatureDefinition, FeatureTrayMenu, FeatureTraySection } from '@ftai/plugin-sdk/features'
import type { TrayMenuExtras, TraySession } from '@/services/app-menu.service'
import type { SessionQueue } from '@/services/chat.service'
import type { HostSession } from '@/services/session.service'
import { createApplication } from '@/stores/react/application'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createFeatureRegistry } from '@/stores/react/features'
import { logger } from '@/lib/logger'
import { applicationFixture, hostSession } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const cleanups: (() => void)[] = []
beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.mocked(logger.error).mockClear()
  vi.mocked(logger.warn).mockClear()
})
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)) }

/** 插件的托盘块：测试改快照、通知变化，记下订阅数。 */
function trayMenu(initial: FeatureTraySection | null) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const menu = {
    getSnapshot: vi.fn(() => snapshot),
    subscribe: vi.fn((listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }),
    select: vi.fn((_itemId: string) => {}),
  } satisfies FeatureTrayMenu
  return {
    menu,
    set(next: FeatureTraySection | null) { snapshot = next; for (const listener of [...listeners]) listener() },
    /** 通知但内容不变（同一个快照）。 */
    poke() { for (const listener of [...listeners]) listener() },
    listeners: () => listeners.size,
  }
}
const section = (patch: Partial<FeatureTraySection> = {}): FeatureTraySection =>
  ({ label: '电脑操控', icons: [], items: [], emptyLabel: '没有进行中的操控', ...patch })
const feature = (id: string, patch: Partial<FeatureDefinition> = {}): FeatureDefinition => ({ id, name: () => id, description: () => id, ...patch })

async function fixture(sessions = [hostSession('a', { title: '整理周报' }), hostSession('b', { title: '修复登录', updatedAt: 2 })]) {
  const f = applicationFixture()
  let main: HostSession[] = sessions
  const side: HostSession[] = []
  f.events.sessions.subscribe.mockImplementation(handler => {
    f.events.sessions.handlers.add(handler)
    handler({ ready: true, sessions: main, sideChats: side })
    return () => { f.events.sessions.handlers.delete(handler) }
  })
  const emitCatalog = () => f.events.sessions.emit({ ready: true, sessions: main, sideChats: [...side] })
  // 队列：会话被核心盯着（当前会话等）时订阅；测试经它推「队列在跑」。
  const queues = new Map<string, (queue: SessionQueue) => void>()
  f.services.chat.watchQueue.mockImplementation((id, handler) => {
    queues.set(id, handler)
    handler({ running: false, items: [] })
    return () => { if (queues.get(id) === handler) queues.delete(id) }
  })
  // 跟随一段运行：开始这一轮后挂起，直到测试让它结束（流正常结束 = 这一轮结束）。
  const finish = new Map<string, () => void>()
  f.services.chat.followSession.mockImplementation(async function* (id, options = {}) {
    yield { type: 'turn-started', turnId: `${id}:1`, operation: 'turn' }
    await new Promise<void>(resolve => {
      finish.set(id, resolve)
      options.detach?.addEventListener('abort', () => resolve(), { once: true })
    })
  })
  const layer = document.createElement('div')
  document.body.append(layer)
  const app = createApplication(f.services)
  app.browserRuntime.setLayer(layer)
  await app.ready
  const registry = createFeatureRegistry()
  const host = createFeatureHost(registry, app)
  host.start()
  cleanups.push(() => { host.dispose(); registry.dispose(); app.dispose() })
  await settle()
  const syncTray = f.services.foundation.menu.syncTray
  const calls = () => syncTray.mock.calls as unknown as [TraySession[], TrayMenuExtras | undefined][]
  const extras = () => calls().at(-1)?.[1]
  return {
    f, app, registry, host, calls, queues, side,
    /** 最近一次同步的插件块。 */
    sections: () => extras()?.sections,
    /** 最近一次同步的「运行中」，保持同步来的顺序。 */
    running: () => extras()?.running,
    async setCatalog(next: HostSession[]) { main = next; emitCatalog(); await settle() },
    emitCatalog,
    async setLocale(locale: 'zh-CN' | 'en-US') { await app.foundation.preferences.setLocale(locale); await settle() },
    async startRun(id: string) {
      f.events.running.emit(id)
      // 夹具自检：这个对话确实进入了运行中（跟随这一段运行）
      await vi.waitFor(() => { expect(app.chat.store.getState().sessions.get(id)?.running, `对话 ${id} 应进入运行中`).toBe(true) })
      await settle()
    },
    async finishRun(id: string) {
      finish.get(id)?.()
      await vi.waitFor(() => { expect(app.chat.store.getState().sessions.get(id)?.running, `对话 ${id} 这一轮应结束`).toBe(false) })
      await settle()
    },
    async click(sectionId: string, itemId: string) { f.events.traySectionItem.emit({ sectionId, itemId }); await settle() },
  }
}

/** 主对话 a 带模型（开侧聊要用）。 */
const withModel = () => [hostSession('a', { title: '整理周报', model: { providerName: 'p', model: 'm' } }), hostSession('b', { title: '修复登录', updatedAt: 2 })]

/** 从主对话 a 开一个侧聊（本窗口的侧聊标签），返回它的会话 id。 */
async function openSideChat(t: Awaited<ReturnType<typeof fixture>>) {
  t.f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
  t.f.services.chat.forkSideChat.mockImplementation(async () => {
    t.side.push(hostSession('side-1', { title: '侧聊', model: { providerName: 'p', model: 'm' } }))
    t.emitCatalog()
    return 'side-1'
  })
  t.app.workspace.selectSession('a')
  await t.app.chat.ensureHistory('a')
  expect(await t.app.sideChats.open('a'), '夹具自检：侧聊开出来了').toBe(true)
  expect(t.app.sideChats.sourceOf('side-1'), '夹具自检：侧聊挂在 a 下').toBe('a')
  await settle()
  return 'side-1'
}

describe('托盘菜单里插件的块', () => {
  it('插件注册了 trayMenu：这一块以 feature:<功能 id> 同步给托盘，内容是插件此刻的快照', async () => {
    const t = await fixture()
    const tray = trayMenu(section())
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    expect(t.sections()).toEqual([{ id: 'feature:computer-use', label: '电脑操控', icons: [], items: [], emptyLabel: '没有进行中的操控' }])
    expect(tray.listeners(), '核心要订阅插件的快照变化').toBe(1)
  })

  it('插件的快照变了并通知：托盘跟着重新同步（被操控的应用换了、图标变了）', async () => {
    const t = await fixture()
    const tray = trayMenu(section())
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    tray.set(section({ icons: ['data:image/png;base64,AAAA'], items: [{ kind: 'action', id: 'stop:s1', label: '停止使用 计算器', enabled: true }, { kind: 'action', id: 'open:s1', label: '打开对话：整理周报', enabled: true }] }))
    await settle()
    expect(t.sections()).toEqual([{
      id: 'feature:computer-use', label: '电脑操控', icons: ['data:image/png;base64,AAAA'], emptyLabel: '没有进行中的操控',
      items: [{ kind: 'action', id: 'stop:s1', label: '停止使用 计算器', enabled: true }, { kind: 'action', id: 'open:s1', label: '打开对话：整理周报', enabled: true }],
    }])
    tray.set(section({ items: [{ kind: 'action', id: 'stop:s1', label: '停止使用 文本编辑', enabled: true }] }))
    await settle()
    expect(t.sections()?.[0]?.items).toEqual([{ kind: 'action', id: 'stop:s1', label: '停止使用 文本编辑', enabled: true }])
    expect(t.sections()?.[0]?.icons).toEqual([])
  })

  it('通知了但内容没变：不重复同步', async () => {
    const t = await fixture()
    const tray = trayMenu(section())
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    expect(t.sections()).toHaveLength(1)
    const count = t.calls().length
    tray.poke()
    tray.set(section())
    await settle()
    expect(t.calls()).toHaveLength(count)
  })

  it('快照是 null：不显示这一块；之后有了内容再显示', async () => {
    const t = await fixture()
    const tray = trayMenu(null)
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    expect(t.sections()).toEqual([])
    tray.set(section())
    await settle()
    expect(t.sections()?.map(each => each.id)).toEqual(['feature:computer-use'])
  })

  it('插件撤销（停用、或不在 macOS 上不注册）：它的块消失、订阅释放，其余照常', async () => {
    const t = await fixture()
    const tray = trayMenu(section())
    const revoke = t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    expect(t.sections()).toHaveLength(1)
    revoke()
    await settle()
    expect(t.sections()).toEqual([])
    expect(tray.listeners(), '撤销后退订').toBe(0)
    expect(t.calls().at(-1)?.[0].map(session => session.id), '最近对话照常').toEqual(['b', 'a'])
    await t.click('feature:computer-use', 'stop:s1')
    expect(tray.menu.select, '撤销后的点击不再送给它').not.toHaveBeenCalled()
  })

  it('两个插件都挂了托盘块：各自一块、按注册顺序；点哪一项只通知那一个插件的那一项，id 与文字里的特殊字符原样', async () => {
    const t = await fixture()
    const odd = 'x:y/z "q" <a&b> 停止\n'
    const alpha = trayMenu(section({ label: 'Alpha & <A>', items: [{ kind: 'action', id: odd, label: '停止使用 "A&B"', enabled: true }] }))
    const beta = trayMenu(section({ label: 'Beta', items: [{ kind: 'action', id: odd, label: 'feature:alpha', enabled: false }] }))
    t.registry.register(feature('alpha', { trayMenu: alpha.menu }))
    t.registry.register(feature('beta', { trayMenu: beta.menu }))
    await settle()
    expect(t.sections()?.map(each => each.id)).toEqual(['feature:alpha', 'feature:beta'])
    expect(t.sections()?.[0]).toMatchObject({ label: 'Alpha & <A>', items: [{ kind: 'action', id: odd, label: '停止使用 "A&B"', enabled: true }] })
    expect(t.sections()?.[1]).toMatchObject({ label: 'Beta', items: [{ kind: 'action', id: odd, label: 'feature:alpha', enabled: false }] })

    await t.click('feature:beta', odd)
    expect(beta.menu.select).toHaveBeenCalledTimes(1)
    expect(beta.menu.select).toHaveBeenCalledWith(odd)
    expect(alpha.menu.select).not.toHaveBeenCalled()

    await t.click('feature:alpha', odd)
    expect(alpha.menu.select).toHaveBeenCalledTimes(1)
    expect(alpha.menu.select).toHaveBeenCalledWith(odd)
    expect(beta.menu.select).toHaveBeenCalledTimes(1)
  })

  it('认不出块 id 的点击（没有这个功能、不带 feature: 前缀、没挂托盘块的功能）：谁也不通知，不出错', async () => {
    const t = await fixture()
    const tray = trayMenu(section({ items: [{ kind: 'action', id: 'stop:s1', label: '停止使用 计算器', enabled: true }] }))
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    t.registry.register(feature('plain'))
    await settle()
    for (const sectionId of ['feature:nobody', 'computer-use', '', 'feature:plain', 'feature:computer-use:extra']) await t.click(sectionId, 'stop:s1')
    expect(tray.menu.select).not.toHaveBeenCalled()
    // 对照：块 id 对上了才送到
    await t.click('feature:computer-use', 'stop:s1')
    expect(tray.menu.select).toHaveBeenCalledTimes(1)
    expect(tray.menu.select).toHaveBeenCalledWith('stop:s1')
  })

  it('只拷契约里的字段：插件快照里多出的字段（含函数）不进托盘载荷', async () => {
    const t = await fixture()
    const extra = { ...section({ items: [{ kind: 'action', id: 'a', label: 'A', enabled: true, onClick: () => {} } as never] }), secret: () => {} } as unknown as FeatureTraySection
    const tray = trayMenu(extra)
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    expect(t.sections()).toEqual([{ id: 'feature:computer-use', label: '电脑操控', icons: [], emptyLabel: '没有进行中的操控', items: [{ kind: 'action', id: 'a', label: 'A', enabled: true }] }])
    expect(Object.keys(t.sections()![0]!).sort()).toEqual(['emptyLabel', 'icons', 'id', 'items', 'label'])
    expect(Object.keys(t.sections()![0]!.items[0]!).sort()).toEqual(['enabled', 'id', 'kind', 'label'])
  })

  it('图标按契约的上限截断：只留 data:image/ 地址、不超过 65536 个字符，取前 3 个，不合要求的不占名额', async () => {
    const t = await fixture()
    const icon = (n: number) => `data:image/png;base64,${n}`
    const huge = `data:image/png;base64,${'A'.repeat(65536)}`
    const tray = trayMenu(section({ icons: [huge, 'https://example.com/a.png', icon(1), icon(2), icon(3), icon(4)] }))
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    expect(t.sections()?.[0]?.icons).toEqual([icon(1), icon(2), icon(3)])
  })

  it('一个插件的快照抛错：跳过它这一块并记日志，其他块与最近对话照常同步', async () => {
    const t = await fixture()
    const broken = trayMenu(section())
    broken.menu.getSnapshot.mockImplementation(() => { throw new Error('boom') })
    const healthy = trayMenu(section({ label: 'Healthy' }))
    t.registry.register(feature('broken', { trayMenu: broken.menu }))
    t.registry.register(feature('healthy', { trayMenu: healthy.menu }))
    await settle()
    expect(t.sections()?.map(each => each.id)).toEqual(['feature:healthy'])
    expect(t.calls().at(-1)?.[0].map(session => session.id)).toEqual(['b', 'a'])
    expect(vi.mocked(logger.error).mock.calls.length + vi.mocked(logger.warn).mock.calls.length, '要记日志').toBeGreaterThan(0)
  })

  it('插件的 select 抛错：只记日志，之后的点击照常送达', async () => {
    const t = await fixture()
    const tray = trayMenu(section({ items: [{ kind: 'action', id: 'stop:s1', label: '停止使用 计算器', enabled: true }] }))
    tray.menu.select.mockImplementationOnce(() => { throw new Error('boom') })
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    await t.click('feature:computer-use', 'stop:s1')
    await t.click('feature:computer-use', 'stop:s1')
    expect(tray.menu.select).toHaveBeenCalledTimes(2)
    expect(vi.mocked(logger.error).mock.calls.length + vi.mocked(logger.warn).mock.calls.length, '要记日志').toBeGreaterThan(0)
  })

  it('应用卸载：退订全部插件的托盘块与主进程的点击事件', async () => {
    const t = await fixture()
    const tray = trayMenu(section())
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    expect(tray.listeners()).toBe(1)
    t.host.dispose()
    t.app.dispose()
    await settle()
    expect(tray.listeners()).toBe(0)
    expect(t.f.events.traySectionItem.handlers.size).toBe(0)
  })
})

describe('托盘菜单里插件的块：进行中', () => {
  it('插件快照标了进行中（active: true）：同步给托盘的这一块带 active: true；没标时不带', async () => {
    const t = await fixture()
    const tray = trayMenu(section())
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    expect(t.sections()?.[0]).not.toHaveProperty('active')

    tray.set(section({ active: true }))
    await settle()
    expect(t.sections()?.[0]).toMatchObject({ id: 'feature:computer-use', active: true })

    tray.set(section({ active: false }))
    await settle()
    expect(t.sections()?.[0]).not.toHaveProperty('active')
  })
})

describe('托盘菜单里插件给的会话项', () => {
  const withSession = (sessionId: string) => section({ items: [{ kind: 'action', id: 'stop:x', label: '停止使用 计算器', enabled: true }, { kind: 'session', sessionId }] })

  it('会话项：核心按会话标题画「打开对话：<标题>」，插件不给文字；点了（主进程推回打开会话）就打开那个对话，不调插件的 select', async () => {
    const t = await fixture()
    await t.setLocale('zh-CN')
    const tray = trayMenu(withSession('a'))
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    expect(t.sections()?.[0]?.items).toEqual([
      { kind: 'action', id: 'stop:x', label: '停止使用 计算器', enabled: true },
      { kind: 'session', sessionId: 'a', label: '打开对话：整理周报' },
    ])
    t.app.workspace.selectSession('b')
    t.f.events.traySession.emit('a')
    await settle()
    expect(t.app.workspace.store.getState().currentSessionId).toBe('a')
    expect(tray.menu.select).not.toHaveBeenCalled()
  })

  it('会话项的标题取不到（不在目录里、或标题为空）：写「打开对话：未命名对话」', async () => {
    const t = await fixture([hostSession('a', { title: '' }), hostSession('b', { title: '修复登录' })])
    await t.setLocale('zh-CN')
    const tray = trayMenu(section({ items: [{ kind: 'session', sessionId: 'a' }, { kind: 'session', sessionId: 'gone' }] }))
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    expect(t.sections()?.[0]?.items).toEqual([
      { kind: 'session', sessionId: 'a', label: '打开对话：未命名对话' },
      { kind: 'session', sessionId: 'gone', label: '打开对话：未命名对话' },
    ])
  })

  it('会话标题变了：托盘跟着重新同步；切换英文时是「Open chat: <标题>」，未命名用核心的英文占位', async () => {
    const t = await fixture()
    await t.setLocale('zh-CN')
    const tray = trayMenu(section({ items: [{ kind: 'session', sessionId: 'a' }, { kind: 'session', sessionId: 'gone' }] }))
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    await t.setCatalog([hostSession('a', { title: '季度复盘' }), hostSession('b', { title: '修复登录', updatedAt: 2 })])
    expect(t.sections()?.[0]?.items[0]).toEqual({ kind: 'session', sessionId: 'a', label: '打开对话：季度复盘' })

    await t.setLocale('en-US')
    expect(t.sections()?.[0]?.items).toEqual([
      { kind: 'session', sessionId: 'a', label: 'Open chat: 季度复盘' },
      { kind: 'session', sessionId: 'gone', label: `Open chat: ${t.app.foundation.messages.t('tray.untitledSession')}` },
    ])
  })
})

describe('托盘菜单里的「运行中」', () => {
  it('没有对话在跑：「运行中」为空', async () => {
    const t = await fixture()
    expect(t.running()).toEqual([])
  })

  it('两个对话在跑一轮：「运行中」列出这两个，带标题与项目；一个这一轮结束就从这一组消失，都结束时为空', async () => {
    const t = await fixture()
    const noProject = t.app.foundation.messages.t('tray.noProject')
    await t.startRun('a')
    await t.startRun('b')
    await vi.waitFor(() => {
      expect(t.running(), '最近开始的在前').toEqual([
        { id: 'b', title: '修复登录', project: noProject },
        { id: 'a', title: '整理周报', project: noProject },
      ])
    })
    await t.finishRun('a')
    await vi.waitFor(() => { expect(t.running()).toEqual([{ id: 'b', title: '修复登录', project: noProject }]) })
    await t.finishRun('b')
    await vi.waitFor(() => { expect(t.running()).toEqual([]) })
  })

  it('运行中的对话标题为空：用与最近对话相同的占位文案', async () => {
    const t = await fixture([hostSession('a', { title: '' })])
    await t.startRun('a')
    await vi.waitFor(() => {
      expect(t.running()).toEqual([{ id: 'a', title: t.app.foundation.messages.t('tray.untitledSession'), project: t.app.foundation.messages.t('tray.noProject') }])
    })
  })

  it('最近开始的在前：一个对话这一轮结束、又开始一轮，排回最前', async () => {
    const t = await fixture()
    await t.startRun('a')
    await t.startRun('b')
    await vi.waitFor(() => { expect(t.running()?.map(session => session.id)).toEqual(['b', 'a']) })
    await t.finishRun('a')
    await t.startRun('a')
    await vi.waitFor(() => { expect(t.running()?.map(session => session.id)).toEqual(['a', 'b']) })
  })

  it('队列在跑的对话也算运行中（与侧栏转圈同一口径）；队列停了就从这一组消失', async () => {
    const t = await fixture()
    t.app.workspace.selectSession('a')
    await vi.waitFor(() => { expect(t.queues.has('a'), '夹具自检：核心订阅了 a 的队列').toBe(true) })
    t.queues.get('a')!({ running: true, items: [] })
    await settle()
    expect(t.app.chat.store.getState().sessions.get('a')?.queue.running, '夹具自检：队列在跑').toBe(true)
    expect(t.app.chat.store.getState().sessions.get('a')?.running, '夹具自检：本机没有跟随这一轮').toBe(false)
    await vi.waitFor(() => {
      expect(t.running()).toEqual([{ id: 'a', title: '整理周报', project: t.app.foundation.messages.t('tray.noProject') }])
    })
    t.queues.get('a')!({ running: false, items: [] })
    await settle()
    await vi.waitFor(() => { expect(t.running()).toEqual([]) })
  })

  it('只有侧聊在跑（主对话自己没在跑）：「运行中」列出它的主对话，不列侧聊', async () => {
    const t = await fixture(withModel())
    const side = await openSideChat(t)
    await t.startRun(side)
    expect(t.app.chat.store.getState().sessions.get('a')?.running, '夹具自检：主对话自己没在跑').toBe(false)
    await vi.waitFor(() => {
      expect(t.running()).toEqual([{ id: 'a', title: '整理周报', project: t.app.foundation.messages.t('tray.noProject') }])
    })
  })

  it('侧聊停了、主对话也没在跑：主对话从「运行中」消失', async () => {
    const t = await fixture(withModel())
    const side = await openSideChat(t)
    await t.startRun(side)
    await vi.waitFor(() => { expect(t.running()?.map(session => session.id)).toEqual(['a']) })
    await t.finishRun(side)
    await vi.waitFor(() => { expect(t.running()).toEqual([]) })
  })

  it('主对话与它的侧聊都在跑：只列主对话一次，侧聊不单列', async () => {
    const t = await fixture(withModel())
    const side = await openSideChat(t)
    await t.startRun(side)
    await t.startRun('a')
    await vi.waitFor(() => { expect(t.running()?.map(session => session.id)).toEqual(['a']) })
    await t.finishRun(side)
    await vi.waitFor(() => { expect(t.running()?.map(session => session.id), '主对话自己还在跑').toEqual(['a']) })
  })

  it('排序按主对话变成在跑的时刻，因侧聊变成在跑也算；一直在跑期间不因换成自己在跑而重排', async () => {
    const t = await fixture(withModel())
    const side = await openSideChat(t)
    await t.startRun(side)
    await vi.waitFor(() => { expect(t.running()?.map(session => session.id)).toEqual(['a']) })
    await t.startRun('b')
    await vi.waitFor(() => { expect(t.running()?.map(session => session.id), 'b 后变成在跑，排在前面').toEqual(['b', 'a']) })
    // a 一直在跑：先是侧聊，再是它自己；变成在跑的时刻还是侧聊开始的那一刻
    await t.startRun('a')
    await t.finishRun(side)
    await vi.waitFor(() => { expect(t.running()?.map(session => session.id)).toEqual(['b', 'a']) })
    // a 停下后再开始，才重新算时刻
    await t.finishRun('a')
    await t.startRun('a')
    await vi.waitFor(() => { expect(t.running()?.map(session => session.id)).toEqual(['a', 'b']) })
  })

  it('插件块与运行中的对话同时在：一次同步里两样都带上', async () => {
    const t = await fixture()
    const tray = trayMenu(section())
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await t.startRun('a')
    await vi.waitFor(() => {
      expect(t.running()?.map(session => session.id)).toEqual(['a'])
      expect(t.sections()?.map(each => each.id)).toEqual(['feature:computer-use'])
    })
  })
})

describe('托盘同步失败', () => {
  it('同步托盘失败一次：之后插件块或运行中的对话变化仍会重新同步，原生应用菜单照常同步', async () => {
    const t = await fixture()
    const syncTray = t.f.services.foundation.menu.syncTray
    syncTray.mockRejectedValueOnce(new Error('ipc down'))
    const tray = trayMenu(section())
    t.registry.register(feature('computer-use', { trayMenu: tray.menu }))
    await settle()
    tray.set(section({ items: [{ kind: 'action', id: 'stop:s1', label: '停止使用 计算器', enabled: true }] }))
    await settle()
    expect(t.sections()?.[0]?.items).toEqual([{ kind: 'action', id: 'stop:s1', label: '停止使用 计算器', enabled: true }])

    syncTray.mockRejectedValueOnce(new Error('ipc down'))
    await t.startRun('a')
    await t.finishRun('a')
    await t.startRun('b')
    await vi.waitFor(() => { expect(t.running()?.map(session => session.id)).toEqual(['b']) })

    const appMenu = t.f.services.foundation.menu.sync.mock.calls.length
    await t.app.foundation.preferences.setLocale('zh-CN')
    await settle()
    expect(t.f.services.foundation.menu.sync.mock.calls.length, '原生应用菜单照常同步').toBeGreaterThan(appMenu)
  })
})
