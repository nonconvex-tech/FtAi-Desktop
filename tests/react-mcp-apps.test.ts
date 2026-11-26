import { afterEach, expect, it, vi } from 'vitest'
import { createMcpApps, mcpAppKey, type McpAppServices } from '@/stores/react/mcp-apps'
import { MCP_APP_MAX_ACTIVE, mcpAppActiveCount } from '@/lib/mcp-app-host'
import { findMcpAppScrollHost, isMcpAppHostHidden, isMcpAppHostInView, moveMcpAppNode } from '@/lib/mcp-app-geometry'
import type { ChatItem, Message } from '@/types'
import { deferred } from './helpers/react-application'

const bridges = vi.hoisted(() => [] as ReturnType<typeof fakeBridge>[])
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/mcp-app-host', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/mcp-app-host')>()
  return { ...actual, createMcpAppBridge: vi.fn(input => { const bridge = fakeBridge(input); bridges.push(bridge); return bridge }), connectMcpAppBridge: vi.fn(async () => {}) }
})
function fakeBridge(input: Parameters<typeof import('@/lib/mcp-app-host')['createMcpAppBridge']>[0]) {
  const listeners = new Map<string, Set<() => void>>()
  return {
    input,
    addEventListener: vi.fn((type: string, callback: () => void) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type)!.add(callback) }),
    removeEventListener: vi.fn((type: string, callback: () => void) => listeners.get(type)?.delete(callback)),
    sendSandboxResourceReady: vi.fn(async () => { for (const handler of listeners.get('initialized') ?? []) handler() }),
    sendToolInputPartial: vi.fn(async (_value: unknown) => {}),
    sendToolInput: vi.fn(async (_value: unknown) => {}), sendToolResult: vi.fn(async (_value: unknown) => {}),
    setHostContext: vi.fn(), getAppCapabilities: vi.fn(() => ({})),
    teardownResource: vi.fn(async () => {}), close: vi.fn(async () => {}),
  }
}
type Item = Extract<ChatItem, { type: 'mcpToolCall' }>
const item = (id = 'call', patch: Partial<Item> = {}): Item => ({ type: 'mcpToolCall', id, server: 'maps', tool: 'view', status: 'completed', resourceUri: 'ui://view', arguments: { query: 'A' }, result: { content: [{ type: 'text', text: 'A' }] }, durationMs: 1, ...patch })
const runtimes: ReturnType<typeof createMcpApps>[] = []
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }
function fixture() {
  const listeners = new Set<(event: unknown) => void>()
  vi.stubGlobal('window', { location: { origin: 'http://localhost', protocol: 'http:' }, matchMedia: () => ({ matches: false }), addEventListener: (_type: string, handler: (event: unknown) => void) => listeners.add(handler), removeEventListener: (_type: string, handler: (event: unknown) => void) => listeners.delete(handler) })
  vi.stubGlobal('document', { documentElement: { lang: 'zh-CN' } })
  vi.stubGlobal('navigator', { maxTouchPoints: 0 })
  const services = {
    mcp: { readAppResource: vi.fn<McpAppServices['mcp']['readAppResource']>(async () => ({ uri: 'ui://view', html: '', csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } })), callAppTool: vi.fn<McpAppServices['mcp']['callAppTool']>(async () => ({ content: [] })) },
    download: vi.fn(async () => true),
  }
  const available = new Set(['a', 'b'])
  const host = { available: (id: string) => available.has(id), sendMessage: vi.fn(async () => false), openLink: vi.fn(async () => {}) }
  const apps = createMcpApps(services, host)
  runtimes.push(apps)
  function frame(ready = true) {
    const target = {}, frame = { contentWindow: target, _src: '', get src() { return this._src }, set src(value: string) { this._src = value; if (ready) queueMicrotask(() => emit(target)) } }
    const emit = (source: unknown) => { for (const listener of listeners) listener({ source, origin: 'null', data: { method: 'ui/notifications/sandbox-proxy-ready' } }) }
    return { element: frame as unknown as HTMLIFrameElement, emit: (source = target) => emit(source) }
  }
  async function open(sessionId = 'a', source = item()) {
    apps.ensure(sessionId, source)
    const key = mcpAppKey(sessionId, source.id), target = frame()
    apps.bindFrame(key, target.element)
    await flush()
    return { key, target, bridge: bridges.at(-1)! }
  }
  return { apps, services, host, available, listeners, open, frame }
}
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(apps => apps.dispose()))
  expect(mcpAppActiveCount()).toBe(0)
  bridges.length = 0
  vi.unstubAllGlobals(); vi.useRealTimers()
})

it('同一资源的重复挂载/快照不重复读资源或握手，几何注销不会销毁 App', async () => {
  const f = fixture(), source = item(), { key, target, bridge } = await f.open('a', source)
  f.apps.ensure('a', { ...source }); f.apps.bindFrame(key, target.element)
  const remove = f.apps.registerHost(key, 'inline', {} as HTMLElement)
  remove(); await flush()
  expect(f.services.mcp.readAppResource).toHaveBeenCalledTimes(1)
  expect(bridges).toHaveLength(1)
  expect(bridge.sendToolInput).toHaveBeenCalledTimes(1)
  expect(bridge.sendToolResult).toHaveBeenCalledTimes(1)
  expect(bridge.close).not.toHaveBeenCalled()
  expect(f.apps.store.getState().entries.get(key)?.phase).toBe('ready')
})

it('跨会话同名调用隔离，工具、消息、下载和链接始终绑定来源', async () => {
  const f = fixture(), a = await f.open(), b = await f.open('b')
  expect(a.key).not.toBe(b.key)
  const call = a.bridge.input.toolCall!
  await call.callAppTool('refresh', {})
  expect(f.services.mcp.callAppTool).toHaveBeenCalledWith('maps', 'refresh', {})
  expect(await a.bridge.input.actions!.sendMessage!('app input')).toBe(false)
  expect(f.host.sendMessage).toHaveBeenCalledExactlyOnceWith('a', 'app input')
  await b.bridge.input.actions!.openLink!('https://example.test/')
  expect(f.host.openLink).toHaveBeenCalledExactlyOnceWith('https://example.test/')
  f.available.delete('a')
  expect(call.isReady()).toBe(false)
  expect(await a.bridge.input.actions!.sendMessage!('late')).toBe(false)
  expect(await a.bridge.input.actions!.downloadFile!([])).toBe(false)
  expect(f.services.download).not.toHaveBeenCalled()
})

it('内置可视化只在用户刚在自己的 iframe 里操作时代发消息，第三方 App 不受限', async () => {
  const f = fixture()
  const visualize = await f.open('a', item('vis', { server: 'ftai_visualize', tool: 'show_widget', resourceUri: 'ui://ftai-visualize/widget.html' }))
  const frame = visualize.target.element as unknown as { ownerDocument: unknown }
  const page = { activeElement: undefined as unknown, defaultView: { navigator: { userActivation: { isActive: false } } } }
  frame.ownerDocument = page
  const send = visualize.bridge.input.actions!.sendMessage!

  // 加载时脚本自动发出：页面没有用户激活
  expect(await send('auto')).toBe(false)
  // 用户刚点了别处（侧栏等），焦点不在这个画布上
  page.defaultView.navigator.userActivation.isActive = true
  expect(await send('elsewhere')).toBe(false)
  expect(f.host.sendMessage).not.toHaveBeenCalled()
  // 用户在画布里点击：焦点在它的 iframe 上且带瞬时激活
  page.activeElement = frame
  f.host.sendMessage.mockResolvedValueOnce(true)
  expect(await send('clicked')).toBe(true)
  expect(f.host.sendMessage).toHaveBeenCalledExactlyOnceWith('a', 'clicked')

  const thirdParty = await f.open('a', item('maps'))
  await thirdParty.bridge.input.actions!.sendMessage!('from app')
  expect(f.host.sendMessage).toHaveBeenLastCalledWith('a', 'from app')
})

it('显式接替保留同一 iframe/连接/名额，仅改资源归属和后续代发目标，旧锚点撤销不碰新锚点', async () => {
  const f = fixture(), source = item(), opened = await f.open('a', source)
  const original = f.apps.store.getState().entries.get(opened.key)!
  f.apps.setMode(opened.key, 'fullscreen')
  const releaseOld = f.apps.registerHost(opened.key, 'inline', {} as HTMLElement)
  const messages: Message[] = [{ id: 'new-message', sessionId: 'b', role: 'assistant', content: '', createdAt: 1, status: 'done', blocks: [{ type: 'tool', item: source }] }]
  f.apps.moveSession('a', 'b', messages)
  const key = mcpAppKey('b', source.id), next = f.apps.store.getState().entries.get(key)!
  expect(next).toMatchObject({ instanceId: original.instanceId, sessionId: 'b', mode: 'fullscreen', phase: 'ready' })
  expect(f.apps.store.getState().entries.has(opened.key)).toBe(false)
  expect(f.apps.store.getState().panels.get('b')).toBe(key)
  const anchor = {} as HTMLElement; f.apps.registerHost(key, 'inline', anchor); releaseOld()
  expect(f.apps.store.getState().hosts.get(key)?.inline?.element).toBe(anchor)
  f.apps.bindFrame(key, opened.target.element)
  await opened.bridge.input.actions!.sendMessage!('moved')
  expect(f.host.sendMessage).toHaveBeenCalledExactlyOnceWith('b', 'moved')
  expect(f.services.mcp.readAppResource).toHaveBeenCalledTimes(1)
  expect(bridges).toHaveLength(1)
  expect(opened.bridge.close).not.toHaveBeenCalled()
  expect(mcpAppActiveCount()).toBe(1)
})

it('截掉的来源不改绑，目标活跃同名资源拒绝覆盖；关闭目标后才允许接替', async () => {
  const f = fixture(), a = await f.open('a'), b = await f.open('b')
  expect(f.apps.canMoveSession('a', 'b')).toBe(false)
  expect(() => f.apps.moveSession('a', 'b', [])).toThrow('mcp_app_destination_busy')
  expect(a.bridge.close).not.toHaveBeenCalled(); expect(b.bridge.close).not.toHaveBeenCalled()
  f.apps.close(b.key); expect(f.apps.canMoveSession('a', 'b')).toBe(true)
  f.apps.moveSession('a', 'b', [])
  expect(f.apps.store.getState().entries.get(a.key)?.sessionId).toBe('a')
  expect(a.bridge.close).not.toHaveBeenCalled()
})

it('工具快照在握手后可更新，等待中的更新顺序交付，不重建 iframe', async () => {
  const f = fixture(), { key, bridge } = await f.open()
  const pending = deferred<void>()
  bridge.sendToolResult.mockImplementationOnce(() => pending.promise)
  f.apps.ensure('a', item('call', { result: { content: [{ type: 'text', text: 'B' }] } }))
  await flush()
  f.apps.ensure('a', item('call', { result: { content: [{ type: 'text', text: 'C' }] } }))
  pending.resolve(); await flush()
  expect(bridge.sendToolResult.mock.calls.map(([value]) => value)).toEqual([{ content: [{ type: 'text', text: 'A' }] }, { content: [{ type: 'text', text: 'B' }] }, { content: [{ type: 'text', text: 'C' }] }])
  expect(f.apps.store.getState().entries.get(key)?.phase).toBe('ready')
  expect(bridges).toHaveLength(1)
})

it('相等快照检查刚结束时的新结果不漏交；隐藏期间的空尺寸不覆盖最后高度', async () => {
  const f = fixture(), { key, bridge } = await f.open()
  f.apps.ensure('a', item())
  f.apps.ensure('a', item('call', { result: { content: [{ type: 'text', text: 'last update' }] } }))
  await flush()
  expect(bridge.sendToolResult).toHaveBeenLastCalledWith({ content: [{ type: 'text', text: 'last update' }] })
  f.apps.setContext(key, bridge.input.hostContext, false)
  bridge.input.onSizeChange(1)
  expect(f.apps.store.getState().entries.get(key)?.height).toBe(240)
  bridge.input.onSizeChange(300)
  expect(f.apps.store.getState().entries.get(key)?.height).toBe(300)
})

it('切模式、切标签和折叠保留实例，显式关闭释放名额，重新打开才换代', async () => {
  const f = fixture(), a = await f.open(), b = await f.open('a', item('other'))
  const original = f.apps.store.getState().entries.get(a.key)!.instanceId
  f.apps.setMode(a.key, 'fullscreen'); f.apps.setMode(b.key, 'fullscreen')
  expect(f.apps.store.getState().panels.get('a')).toBe(b.key)
  f.apps.setMode(a.key, 'fullscreen'); f.apps.setMode(a.key, 'inline'); f.apps.toggle(a.key)
  expect(f.apps.store.getState().entries.get(a.key)?.instanceId).toBe(original)
  expect(a.bridge.close).not.toHaveBeenCalled()
  f.apps.close(a.key); await flush()
  expect(a.bridge.close).toHaveBeenCalledTimes(1)
  expect(a.bridge.input.toolCall!.isReady()).toBe(false)
  expect(mcpAppActiveCount()).toBe(1)
  f.apps.reopen(a.key)
  expect(f.apps.store.getState().entries.get(a.key)?.instanceId).not.toBe(original)
})

it('过期锚点清理不撤新锚点，也不撤另一模式的位置', async () => {
  const f = fixture(), { key } = await f.open()
  const old = f.apps.registerHost(key, 'inline', {} as HTMLElement)
  const inline = {} as HTMLElement, panel = {} as HTMLElement
  const removeInline = f.apps.registerHost(key, 'inline', inline), removePanel = f.apps.registerHost(key, 'fullscreen', panel)
  old(); expect(f.apps.store.getState().hosts.get(key)?.inline?.element).toBe(inline)
  removeInline(); expect(f.apps.store.getState().hosts.get(key)?.fullscreen?.element).toBe(panel)
  removePanel(); expect(f.apps.store.getState().hosts.size).toBe(0)
})

it('所有活动 App 均可见且达上限时明确失败，关闭后可重新打开', async () => {
  const f = fixture()
  for (let i = 0; i < MCP_APP_MAX_ACTIVE; i++) await f.open('a', item('call-' + i))
  const extra = await f.open('a', item('extra'))
  expect(f.apps.store.getState().entries.get(extra.key)?.errorKey).toBe('chat.mcpApp.tooManyApps')
  expect(f.services.mcp.readAppResource).toHaveBeenCalledTimes(MCP_APP_MAX_ACTIVE)
  f.apps.close(mcpAppKey('a', 'call-0')); f.apps.reopen(extra.key)
  f.apps.bindFrame(extra.key, f.frame().element); await flush()
  expect(f.apps.store.getState().entries.get(extra.key)?.phase).toBe('ready')
  expect(mcpAppActiveCount()).toBe(MCP_APP_MAX_ACTIVE)
})

it('活动名额耗尽时按 LRU 休眠已滚出视口的内联实例并保留高度，滚回视口时自动唤醒恢复', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1000)
  const f = fixture()
  const opened: Awaited<ReturnType<typeof f.open>>[] = []
  for (let i = 0; i < MCP_APP_MAX_ACTIVE; i++) {
    vi.setSystemTime(1000 + i * 100)
    const instance = await f.open('a', item('call-' + i))
    instance.bridge.input.onSizeChange(320 + i)
    f.apps.setContext(instance.key, instance.bridge.input.hostContext, true)
    opened.push(instance)
  }
  // 将 call-2 与 call-1 先后滚出视口：call-1 的最后活跃时刻更早（1100 < 1200），应优先被 LRU 回收。
  f.apps.setContext(opened[2]!.key, opened[2]!.bridge.input.hostContext, false)
  f.apps.setContext(opened[1]!.key, opened[1]!.bridge.input.hostContext, false)

  const extra = await f.open('a', item('call-extra'))
  expect(f.apps.store.getState().entries.get(extra.key)?.phase).toBe('ready')
  const hibernated = f.apps.store.getState().entries.get(opened[1]!.key)!
  expect(hibernated.phase).toBe('hibernated')
  expect(hibernated.height).toBe(321)
  expect(opened[1]!.bridge.close).toHaveBeenCalledTimes(1)
  expect(mcpAppActiveCount()).toBe(MCP_APP_MAX_ACTIVE)

  // 用户滚回 call-1：唤醒换代，同时将仍在视口外的 call-2 休眠腾出名额。
  const oldInstanceId = hibernated.instanceId
  f.apps.wake(opened[1]!.key)
  const waking = f.apps.store.getState().entries.get(opened[1]!.key)!
  expect(waking.phase).toBe('loading')
  expect(waking.height).toBe(321)
  expect(waking.instanceId).not.toBe(oldInstanceId)
  f.apps.bindFrame(opened[1]!.key, f.frame().element); await flush()
  expect(f.apps.store.getState().entries.get(opened[1]!.key)?.phase).toBe('ready')
  expect(f.apps.store.getState().entries.get(opened[2]!.key)?.phase).toBe('hibernated')
  expect(mcpAppActiveCount()).toBe(MCP_APP_MAX_ACTIVE)
})

it('流式 inProgress 期间节流推送 sendToolInputPartial，定稿 completed 后切换为完整 sendToolInput 与 sendToolResult', async () => {
  vi.useFakeTimers(); vi.setSystemTime(5000)
  const f = fixture()
  const streaming = await f.open('a', item('w-1', {
    server: 'ftai_visualize',
    tool: 'show_widget',
    status: 'inProgress',
    arguments: { title: 'arch', widget_code: '<svg>' },
    result: { content: [] },
  }))
  expect(f.apps.store.getState().entries.get(streaming.key)?.phase).toBe('ready')
  expect(streaming.bridge.sendToolInputPartial).toHaveBeenCalledTimes(1)
  expect(streaming.bridge.sendToolInput).not.toHaveBeenCalled()

  // 50ms 窗口内的多次流式增量合并到尾沿发送
  vi.setSystemTime(5010)
  f.apps.ensure('a', item('w-1', { server: 'ftai_visualize', tool: 'show_widget', status: 'inProgress', arguments: { title: 'arch', widget_code: '<svg><rect' }, result: { content: [] } }))
  vi.setSystemTime(5025)
  f.apps.ensure('a', item('w-1', { server: 'ftai_visualize', tool: 'show_widget', status: 'inProgress', arguments: { title: 'arch', widget_code: '<svg><rect/></svg>' }, result: { content: [] } }))
  expect(streaming.bridge.sendToolInputPartial).toHaveBeenCalledTimes(1)

  vi.advanceTimersByTime(50)
  expect(streaming.bridge.sendToolInputPartial).toHaveBeenCalledTimes(2)
  expect(streaming.bridge.sendToolInputPartial).toHaveBeenLastCalledWith({
    arguments: { title: 'arch', widget_code: '<svg><rect/></svg>' },
  })

  // 工具落盘完成：推送完整输入与结果
  f.apps.ensure('a', item('w-1', {
    server: 'ftai_visualize',
    tool: 'show_widget',
    status: 'completed',
    arguments: { title: 'arch', widget_code: '<svg><rect/></svg>' },
    result: { content: [{ type: 'text', text: 'Rendered' }] },
  }))
  await flush()
  expect(streaming.bridge.sendToolInput).toHaveBeenCalledExactlyOnceWith({
    arguments: { title: 'arch', widget_code: '<svg><rect/></svg>' },
  })
  expect(streaming.bridge.sendToolResult).toHaveBeenCalledTimes(1)
})

it.each(['resource', 'sandbox'] as const)('在 %s 等待期间卸载，立即清理等待/监听，迟到完成不建立连接', async phase => {
  vi.useFakeTimers()
  const f = fixture(), loaded = deferred<Awaited<ReturnType<McpAppServices['mcp']['readAppResource']>>>()
  if (phase === 'resource') f.services.mcp.readAppResource.mockReturnValue(loaded.promise)
  f.apps.ensure('a', item()); f.apps.bindFrame(mcpAppKey('a', 'call'), f.frame(false).element)
  await flush()
  await f.apps.dispose(); await flush()
  loaded.resolve({ uri: 'ui://view', html: '', csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } }); await flush()
  expect(f.listeners.size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
  expect(bridges).toHaveLength(0)
  expect(f.apps.store.getState().entries.size).toBe(0)
})

it('仅来源 iframe 的 sandbox-ready 有效；超时关闭且释放名额与监听', async () => {
  vi.useFakeTimers()
  const f = fixture(), target = f.frame(false), key = mcpAppKey('a', 'call')
  f.apps.ensure('a', item()); f.apps.bindFrame(key, target.element); await flush()
  target.emit({}); await flush(); expect(bridges).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(10_000); await flush()
  expect(f.apps.store.getState().entries.get(key)?.errorKey).toBe('chat.mcpApp.loadFailed')
  expect(f.listeners.size).toBe(0); expect(vi.getTimerCount()).toBe(0)
  expect(mcpAppActiveCount()).toBe(0)
})

it('来源换服务器先撤旧连接；来源移除/归档只释放对应会话，迟到工具响应无效', async () => {
  const f = fixture(), a = await f.open(), b = await f.open('b')
  const pending = deferred<{ content: [] }>()
  f.services.mcp.callAppTool.mockReturnValue(pending.promise)
  const reply = a.bridge.input.toolCall!.callAppTool('refresh', {})
  const rejected = expect(reply).rejects.toThrow('mcp_app_disposed')
  f.apps.ensure('a', item('call', { server: 'other' }))
  expect(a.bridge.close).toHaveBeenCalledTimes(1)
  pending.resolve({ content: [] }); await rejected
  f.apps.reconcile('a', [])
  expect(f.apps.store.getState().entries.has(a.key)).toBe(false)
  expect(b.bridge.close).not.toHaveBeenCalled()
  f.available.delete('b')
  f.apps.reconcile('b', [{ blocks: [{ type: 'tool', item: item() }] }] as Message[])
  expect(b.bridge.close).toHaveBeenCalledTimes(1)
})

it('轮首补放暂时清空工具块时保留 App，终态确实移除来源后才关闭', async () => {
  const f = fixture(), { key, bridge } = await f.open()
  const old = [{ id: 'assistant', status: 'streaming', blocks: [{ type: 'tool', item: item() }] }] as Message[]
  const rebuilding = [{ id: 'assistant', status: 'streaming', blocks: [] }] as unknown as Message[]
  f.apps.reconcile('a', rebuilding, old)
  f.apps.reconcile('a', rebuilding, rebuilding)
  expect(bridge.close).not.toHaveBeenCalled()
  expect(f.apps.store.getState().entries.has(key)).toBe(true)
  f.apps.reconcile('a', [{ ...rebuilding[0], status: 'done' }])
  expect(bridge.close).toHaveBeenCalledTimes(1)
})

it('moveMcpAppNode 优先在同文档树内调用 moveBefore，断连或无此接口时回退 appendChild', () => {
  const root = {}
  const moved: Array<{ target: unknown; node: unknown; ref: unknown }> = []
  const appended: Array<{ target: unknown; node: unknown }> = []
  const makeEl = (connected: boolean, withMoveBefore: boolean) => {
    const el = {
      isConnected: connected,
      parentNode: null as unknown,
      getRootNode: () => root,
      contains: () => false,
      appendChild: vi.fn((child: { parentNode: unknown }) => {
        child.parentNode = el
        appended.push({ target: el, node: child })
        return child
      }),
      ...(withMoveBefore
        ? {
            moveBefore: vi.fn((child: { parentNode: unknown }, ref: unknown) => {
              child.parentNode = el
              moved.push({ target: el, node: child, ref })
            }),
          }
        : {}),
    }
    return el as unknown as HTMLElement
  }

  const stash = makeEl(true, true)
  const anchor = makeEl(true, true)
  const legacy = makeEl(true, false)
  const shell = makeEl(false, true)

  // 首次挂载（shell 尚未接入文档）：走 appendChild
  moveMcpAppNode(stash, shell)
  expect(appended).toHaveLength(1)
  expect(moved).toHaveLength(0)

  // 接入文档后再跨父节点迁入 anchor：走原子 moveBefore
  ;(shell as unknown as { isConnected: boolean }).isConnected = true
  moveMcpAppNode(anchor, shell)
  expect(moved).toEqual([{ target: anchor, node: shell, ref: null }])

  // 重复迁入当前父节点为空操作
  moveMcpAppNode(anchor, shell)
  expect(moved).toHaveLength(1)

  // 目标不支持 moveBefore 时安全回退 appendChild
  moveMcpAppNode(legacy, shell)
  expect(appended).toHaveLength(2)
})

it('宿主注销前同步触发撤离钩子（含 moveSession 改绑后的旧锚点），setVisible 仅更新可见态不重发 hostContext', async () => {
  vi.useFakeTimers(); vi.setSystemTime(2000)
  const f = fixture(), { key, bridge } = await f.open('a', item('call-evac'))
  const evacuated: HTMLElement[] = []
  const clearEvacuator = f.apps.setHostEvacuator(element => evacuated.push(element))
  const oldAnchor = { id: 'old-anchor' } as unknown as HTMLElement
  const releaseOld = f.apps.registerHost(key, 'inline', oldAnchor)

  // moveSession 会先删除 oldKey 的 hosts 记录，旧锚点随后卸载时仍须触发撤离钩子以保护 iframe 不随旧 DOM 断连。
  const messages: Message[] = [{ id: 'm1', sessionId: 'b', role: 'assistant', content: '', createdAt: 1, status: 'done', blocks: [{ type: 'tool', item: item('call-evac') }] }]
  f.apps.moveSession('a', 'b', messages)
  releaseOld()
  expect(evacuated).toEqual([oldAnchor])
  clearEvacuator()

  // setVisible 只刷新内部可见性与活跃时间，不重发 bridge.setHostContext
  const movedKey = mcpAppKey('b', 'call-evac')
  bridge.setHostContext.mockClear()
  f.apps.setVisible(movedKey, false)
  f.apps.setVisible(movedKey, true)
  expect(bridge.setHostContext).not.toHaveBeenCalled()
})

it('findMcpAppScrollHost / isMcpAppHostHidden / isMcpAppHostInView 正确识别滚动祖先与初始可见性', () => {
  const doc = { documentElement: {}, body: {} }
  const scrollHost = {
    ownerDocument: doc,
    parentElement: doc.body,
    getBoundingClientRect: () => ({ left: 0, top: 100, right: 600, bottom: 500, width: 600, height: 400 }),
  } as unknown as HTMLElement
  const wrapper = { ownerDocument: doc, parentElement: scrollHost } as unknown as HTMLElement
  const visibleAnchor = {
    ownerDocument: doc,
    isConnected: true,
    parentElement: wrapper,
    closest: () => null,
    getBoundingClientRect: () => ({ left: 20, top: 150, right: 520, bottom: 350, width: 500, height: 200 }),
  } as unknown as HTMLElement
  const offscreenAnchor = {
    ownerDocument: doc,
    isConnected: true,
    parentElement: wrapper,
    closest: () => null,
    getBoundingClientRect: () => ({ left: 20, top: 550, right: 520, bottom: 750, width: 500, height: 200 }),
  } as unknown as HTMLElement
  const hiddenAnchor = {
    ownerDocument: doc,
    isConnected: true,
    parentElement: wrapper,
    closest: () => ({}),
    getBoundingClientRect: () => ({ left: 20, top: 150, right: 520, bottom: 350, width: 500, height: 200 }),
  } as unknown as HTMLElement
  vi.stubGlobal('getComputedStyle', (el: unknown) =>
    el === scrollHost ? { overflowY: 'auto' } : { overflowY: 'visible' },
  )

  expect(findMcpAppScrollHost(visibleAnchor)).toBe(scrollHost)
  expect(isMcpAppHostHidden(visibleAnchor)).toBe(false)
  expect(isMcpAppHostHidden(hiddenAnchor)).toBe(true)
  expect(isMcpAppHostInView(visibleAnchor, scrollHost)).toBe(true)
  expect(isMcpAppHostInView(offscreenAnchor, scrollHost)).toBe(false)
  expect(isMcpAppHostInView(hiddenAnchor, scrollHost)).toBe(false)
})
