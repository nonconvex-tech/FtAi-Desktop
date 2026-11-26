import { createStore } from 'zustand/vanilla'
import type { mcpService } from '@/services/mcp.service'
import type { downloadMcpAppFiles } from '@/services/mcp-app-download.service'
import type { ChatItem, Message } from '@/types'
import {
  acquireMcpAppSlot, releaseMcpAppSlot, buildMcpAppHostContext, connectMcpAppBridge,
  createMcpAppBridge, currentMcpAppHostOrigin, frameHasUserActivation, isVisualizeMcpTool, mcpAppControlsDisplayMode,
  toMcpAppJsonPayload, toMcpUiResourceCsp, toMcpUiToolResult,
  MCP_APP_INITIALIZATION_TIMEOUT_MS, MCP_APP_LIFECYCLE_TIMEOUT_MS,
  type McpAppDisplayMode,
} from '@/lib/mcp-app-host'
import { logger } from '@/lib/logger'

type Item = Extract<ChatItem, { type: 'mcpToolCall' }>
type Bridge = ReturnType<typeof createMcpAppBridge>

/** 流式 `ui/notifications/tool-input-partial` 通知节流窗口（毫秒），兼顾画布平滑刷新与 postMessage 开销。 */
const PARTIAL_INPUT_THROTTLE_MS = 50

export interface McpAppServices {
  mcp: Pick<typeof mcpService, 'readAppResource' | 'callAppTool'>
  download: typeof downloadMcpAppFiles
}
export interface McpAppEntry {
  key: string
  instanceId: string
  sessionId: string
  item: Item
  phase: 'loading' | 'ready' | 'hibernated' | 'failed'
  errorKey?: string
  height: number
  prefersBorder: boolean
  hostToggle: boolean
  mode: McpAppDisplayMode
  collapsed: boolean
}
type Hosts = Partial<Record<McpAppDisplayMode, { element: HTMLElement }>>
interface Runtime {
  entry: McpAppEntry
  abort: AbortController
  bridge?: Bridge
  frame?: HTMLIFrameElement
  context?: Parameters<Bridge['setHostContext']>[0]
  slot: boolean
  initialized: boolean
  phase?: string
  delivering?: Promise<void>
  deliveryDirty?: boolean
  visible?: boolean
  lastActiveAt: number
  ownerMessageId?: string
  input?: string
  result?: string
  partial?: string
  lastPartialAt?: number
  partialTimer?: ReturnType<typeof setTimeout>
}
export const mcpAppKey = (sessionId: string, itemId: string) => JSON.stringify([sessionId, itemId])

/**
 * 应用拥有 App 实例，锚点只拥有位置。切会话/设置不销毁连接；来源移除、失败和应用销毁才释放；
 * 名额耗尽时按 LRU 将已滚出视口（`visible === false`）且已完成的内联实例转入 `hibernated` 占位，滚回视口时经 `wake` 恢复。
 */
export function createMcpApps(services: McpAppServices, host: {
  available(sessionId: string): boolean
  sendMessage(sessionId: string, text: string): Promise<boolean>
  openLink(url: string): Promise<void>
  onFullscreen?(sessionId: string): void
}) {
  const store = createStore<{ entries: ReadonlyMap<string, McpAppEntry>; hosts: ReadonlyMap<string, Hosts>; panels: ReadonlyMap<string, string> }>(() => ({ entries: new Map(), hosts: new Map(), panels: new Map() }))
  const runtimes = new Map<string, Runtime>()
  let hostEvacuator: ((element: HTMLElement) => void) | undefined
  let disposed = false
  const live = (run: Runtime) => !disposed && !run.abort.signal.aborted && runtimes.get(run.entry.key) === run
  function clearPartialTimer(run: Runtime) {
    if (run.partialTimer !== undefined) {
      clearTimeout(run.partialTimer)
      run.partialTimer = undefined
    }
  }
  function patch(run: Runtime, changes: Partial<McpAppEntry>) {
    if (!live(run)) return
    run.entry = { ...run.entry, ...changes }
    store.setState({ entries: new Map(store.getState().entries).set(run.entry.key, run.entry) })
  }
  function log(run: Runtime, phase: string, result: string, error?: unknown) {
    const payload = { diagnosticId: run.entry.instanceId, sessionId: run.entry.sessionId, toolCallId: run.entry.item.id, server: run.entry.item.server, phase, result,
      errorCode: error && typeof error === 'object' && 'code' in error ? error.code : error instanceof Error ? error.message : undefined }
    if (error) logger.warn('[react:mcp-app] lifecycle', payload)
    else logger.info('[react:mcp-app] lifecycle', payload)
  }
  /** 只取消本地等待，不声称能中断已经发往宿主的资源/工具请求；清理后不留超时器或监听。 */
  function wait<T>(run: Runtime, pending: Promise<T>, label: string, timeout = MCP_APP_LIFECYCLE_TIMEOUT_MS): Promise<T> {
    run.phase = label
    log(run, label, 'started')
    return new Promise((resolve, reject) => {
      const end = () => { clearTimeout(timer); run.abort.signal.removeEventListener('abort', cancel) }
      const cancel = () => { end(); reject(new Error('mcp_app_disposed')) }
      const timer = setTimeout(() => { end(); reject(new Error(`${label}_timeout`)) }, timeout)
      run.abort.signal.addEventListener('abort', cancel, { once: true })
      pending.then(value => { end(); if (live(run)) log(run, label, 'accepted'); resolve(value) }, error => { end(); reject(error) })
      if (run.abort.signal.aborted) cancel()
    })
  }
  function stop(run: Runtime) {
    clearPartialTimer(run)
    run.abort.abort()
    run.initialized = false
    run.frame = undefined
    if (run.slot) { releaseMcpAppSlot(run.entry.instanceId); run.slot = false }
    const bridge = run.bridge
    run.bridge = undefined
    if (!bridge) return Promise.resolve()
    // 先通知 View 收尾，再立即关闭 Transport，避免卸载后的 pending RPC 继续占用消息监听。
    void bridge.teardownResource({}).catch(() => {})
    log(run, 'teardown', 'accepted')
    return bridge.close().catch(error => log(run, 'teardown', 'rejected', error))
  }
  function fail(run: Runtime, errorKey: string, error?: unknown) {
    if (!live(run)) return
    patch(run, { phase: 'failed', errorKey, hostToggle: false, mode: 'inline' })
    if (errorKey === 'chat.mcpApp.closed' || errorKey === 'chat.mcpApp.closedByApp') log(run, 'close', 'accepted')
    else log(run, run.phase ?? 'load', 'rejected', error ?? new Error(errorKey))
    void stop(run)
  }
  /** 将已滚出视口且完成定稿的内联实例转入休眠：保留最后测量高度与条目身份，释放 iframe 与活跃名额。 */
  function hibernate(victim: Runtime) {
    void stop(victim)
    victim.abort = new AbortController()
    victim.input = undefined
    victim.result = undefined
    victim.partial = undefined
    victim.lastPartialAt = undefined
    patch(victim, { phase: 'hibernated', hostToggle: false })
    log(victim, 'hibernate', 'accepted')
  }
  function evictLeastRecentOffscreen(exclude: Runtime): boolean {
    let victim: Runtime | undefined
    for (const candidate of runtimes.values()) {
      if (
        candidate === exclude ||
        !candidate.slot ||
        candidate.entry.phase !== 'ready' ||
        candidate.entry.mode !== 'inline' ||
        candidate.visible !== false ||
        candidate.entry.item.status !== 'completed'
      ) continue
      if (!victim || candidate.lastActiveAt < victim.lastActiveAt) {
        victim = candidate
      }
    }
    if (!victim) return false
    hibernate(victim)
    return true
  }
  function setMode(key: string, mode: McpAppDisplayMode) {
    const run = runtimes.get(key)
    if (!run || !live(run) || !host.available(run.entry.sessionId)) return
    run.lastActiveAt = Date.now()
    patch(run, { mode, collapsed: false })
    const panels = new Map(store.getState().panels)
    if (mode === 'fullscreen') host.onFullscreen?.(run.entry.sessionId)
    if (mode === 'fullscreen') panels.set(run.entry.sessionId, key)
    else if (panels.get(run.entry.sessionId) === key) panels.delete(run.entry.sessionId)
    store.setState({ panels })
  }
  function flushPartial(run: Runtime) {
    run.partialTimer = undefined
    if (!live(run) || !run.initialized || !run.bridge || run.entry.item.status !== 'inProgress') return
    const rawArgs = run.entry.item.arguments
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : undefined
    const snapshot = JSON.stringify(args) ?? 'null'
    if (run.partial === snapshot) return
    run.partial = snapshot
    run.lastPartialAt = Date.now()
    void run.bridge.sendToolInputPartial?.({
      arguments: toMcpAppJsonPayload(args) as Record<string, unknown> | undefined,
    })?.catch(() => {})
  }
  function schedulePartial(run: Runtime, immediate = false) {
    if (!live(run) || !run.initialized || !run.bridge || run.entry.item.status !== 'inProgress') return
    const rawArgs = run.entry.item.arguments
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : undefined
    const snapshot = JSON.stringify(args) ?? 'null'
    if (run.partial === snapshot) return
    const elapsed = Date.now() - (run.lastPartialAt ?? 0)
    if (immediate || elapsed >= PARTIAL_INPUT_THROTTLE_MS) {
      clearPartialTimer(run)
      flushPartial(run)
      return
    }
    if (run.partialTimer === undefined) {
      run.partialTimer = setTimeout(() => flushPartial(run), Math.max(1, PARTIAL_INPUT_THROTTLE_MS - elapsed))
    }
  }
  async function deliver(run: Runtime): Promise<void> {
    if (!live(run) || !run.initialized || !run.bridge) return
    if (run.entry.item.status === 'inProgress') {
      schedulePartial(run)
      return
    }
    clearPartialTimer(run)
    if (run.delivering) { run.deliveryDirty = true; return run.delivering }
    run.deliveryDirty = false
    run.delivering = (async () => {
      // 更新在等待中到达时，按最新快照继续送；相同参数/结果不会因 React 重渲染而重发。
      while (live(run) && run.bridge && run.entry.item.status === 'completed') {
        const item = run.entry.item
        const args = item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments) ? item.arguments : undefined
        const input = JSON.stringify(args) ?? 'null', result = JSON.stringify(item.result)
        if (run.input === input && run.result === result) break
        if (run.input !== input) {
          await wait(run, run.bridge.sendToolInput({ arguments: toMcpAppJsonPayload(args) as Record<string, unknown> | undefined }), 'tool_input')
          if (!live(run)) return
          run.input = input
        }
        if (run.result !== result) {
          await wait(run, run.bridge.sendToolResult(toMcpUiToolResult(item.result)), 'tool_result')
          if (!live(run)) return
          run.result = result
        }
      }
    })().catch(error => { if (live(run)) fail(run, 'chat.mcpApp.loadFailed', error) }).finally(() => {
      run.delivering = undefined
      // 相等快照的检查与 Promise finally 之间仍可能收到新帧，补一轮检查避免漏掉最后一次更新。
      if (live(run) && run.deliveryDirty) void deliver(run)
    })
    return run.delivering
  }
  async function start(run: Runtime, frame: HTMLIFrameElement) {
    const { item, instanceId } = run.entry
    const visualize = isVisualizeMcpTool(item.server, item.tool)
    run.slot = acquireMcpAppSlot(instanceId)
    if (!run.slot && evictLeastRecentOffscreen(run)) {
      run.slot = acquireMcpAppSlot(instanceId)
    }
    if (!run.slot) { fail(run, 'chat.mcpApp.tooManyApps'); return }
    try {
      const resource = await wait(run, services.mcp.readAppResource(item.server, item.resourceUri), 'resource_read')
      if (!live(run)) return
      patch(run, { prefersBorder: resource.prefersBorder === true })
      const url = new URL(`ftai-mcp-app://${instanceId}/sandbox-proxy.html`)
      url.searchParams.set('hostOrigin', currentMcpAppHostOrigin())
      url.searchParams.set('csp', JSON.stringify(toMcpUiResourceCsp(resource)))
      let ready!: () => void
      const readyPromise = new Promise<void>(resolve => { ready = resolve })
      const onMessage = (event: MessageEvent) => {
        if (event.source !== frame.contentWindow || (url.origin !== 'null' && event.origin !== url.origin)) return
        if (event.data?.method === 'ui/notifications/sandbox-proxy-ready') ready()
      }
      window.addEventListener('message', onMessage)
      try { frame.src = url.href; await wait(run, readyPromise, 'sandbox_proxy') }
      finally { window.removeEventListener('message', onMessage) }
      if (!live(run)) return
      let initialized!: () => void
      const initializedPromise = new Promise<void>(resolve => { initialized = resolve })
      const context = run.context ?? buildMcpAppHostContext({ toolCallId: item.id, toolName: item.tool, theme: 'light', locale: document.documentElement.lang || 'zh-CN', width: 640 })
      const allowed = () => live(run) && run.initialized && host.available(run.entry.sessionId)
      const bridge = createMcpAppBridge({
        resource, hostContext: context,
        onSizeChange: height => {
          // hidden 祖先会让 SDK 的自动尺寸观测归零（共享适配归一到 1）；保活期间不采纳该空布局。
          if (live(run) && run.entry.mode === 'inline' && (run.visible || height > 1)) patch(run, { height })
        },
        onRequestTeardown: () => fail(run, 'chat.mcpApp.closedByApp'),
        onRequestDisplayMode: requested => { if (allowed() && (requested === 'inline' || requested === 'fullscreen')) setMode(run.entry.key, requested); return run.entry.mode },
        toolCall: { isReady: allowed, callAppTool: async (tool, args) => {
          const result = await services.mcp.callAppTool(item.server, tool, args)
          if (!allowed()) throw new Error('mcp_app_disposed')
          return result
        } },
        actions: {
          // 内置可视化只在用户刚在画布里操作时代发消息（见 frameHasUserActivation）；第三方 App 的代码来自用户装的服务器，不加这道限制
          sendMessage: async text => allowed() && (!visualize || frameHasUserActivation(run.frame)) && await host.sendMessage(run.entry.sessionId, text),
          openLink: async url => { if (!allowed()) throw new Error('mcp_app_disposed'); await host.openLink(url) },
          downloadFile: async contents => allowed() && await services.download(contents),
        },
      })
      const onInitialized = () => initialized()
      bridge.addEventListener('initialized', onInitialized)
      run.bridge = bridge
      try {
        await wait(run, connectMcpAppBridge(bridge, frame), 'bridge_connect')
        if (!live(run)) return
        await wait(run, bridge.sendSandboxResourceReady({ html: resource.html, sandbox: 'allow-scripts allow-same-origin', csp: toMcpUiResourceCsp(resource) }), 'resource_delivery')
        await wait(run, initializedPromise, 'view_initialize', MCP_APP_INITIALIZATION_TIMEOUT_MS)
      } finally { bridge.removeEventListener('initialized', onInitialized) }
      if (!live(run)) return
      run.initialized = true
      if (run.context) bridge.setHostContext(run.context)
      const hostToggle = !mcpAppControlsDisplayMode(bridge.getAppCapabilities())
      if (run.entry.item.status === 'inProgress') {
        patch(run, { phase: 'ready', hostToggle })
        schedulePartial(run, true)
      } else {
        await deliver(run)
        if (!live(run)) return
        patch(run, { phase: 'ready', hostToggle })
      }
      log(run, 'initialized', 'accepted')
    } catch (error) { if (live(run)) fail(run, 'chat.mcpApp.loadFailed', error) }
  }
  function remove(key: string) {
    const run = runtimes.get(key)
    if (!run) return
    runtimes.delete(key)
    void stop(run)
    const entries = new Map(store.getState().entries), hosts = new Map(store.getState().hosts)
    entries.delete(key); hosts.delete(key)
    const panels = new Map(store.getState().panels)
    if (panels.get(run.entry.sessionId) === key) panels.delete(run.entry.sessionId)
    store.setState({ entries, hosts, panels })
  }
  function ensure(sessionId: string, item: Item) {
    if (disposed || !host.available(sessionId) || !item.resourceUri) return
    const key = mcpAppKey(sessionId, item.id), previous = runtimes.get(key)
    // 流式阶段被中止的未完成可视化（status === 'failed'）不保留半截画布或重开入口，立即释放名额。
    if (item.status === 'failed') {
      if (previous) remove(key)
      return
    }
    if (previous && previous.entry.item.server === item.server && previous.entry.item.tool === item.tool && previous.entry.item.resourceUri === item.resourceUri) {
      if (previous.entry.item !== item && live(previous)) { patch(previous, { item }); void deliver(previous) }
      return
    }
    if (previous) remove(key)
    const entry: McpAppEntry = { key, instanceId: crypto.randomUUID(), sessionId, item, phase: 'loading', height: 240, prefersBorder: false, hostToggle: false, mode: 'inline', collapsed: false }
    runtimes.set(key, { entry, abort: new AbortController(), slot: false, initialized: false, lastActiveAt: Date.now() })
    store.setState({ entries: new Map(store.getState().entries).set(key, entry) })
  }
  return {
    store, setMode, ensure,
    canMoveSession(oldId: string, newId: string) {
      return !disposed && [...runtimes.values()].filter(run => run.entry.sessionId === oldId).every(run => {
        const target = runtimes.get(mcpAppKey(newId, run.entry.item.id))
        return !target || target.entry.phase === 'failed' || target.entry.phase === 'hibernated'
      })
    },
    moveSession(oldId: string, newId: string, messages: readonly Message[]) {
      if (!this.canMoveSession(oldId, newId)) throw new Error('mcp_app_destination_busy')
      const items = new Map(messages.flatMap(message => message.blocks?.flatMap(block => block.type === 'tool' && block.item.type === 'mcpToolCall' ? [[block.item.id, block.item] as const] : []) ?? []))
      const moved = [...runtimes.values()].filter(run => {
        const item = items.get(run.entry.item.id)
        return run.entry.sessionId === oldId && item?.server === run.entry.item.server && item.tool === run.entry.item.tool && item.resourceUri === run.entry.item.resourceUri
      })
      for (const run of moved) {
        const oldKey = run.entry.key, key = mcpAppKey(newId, run.entry.item.id)
        if (runtimes.has(key)) remove(key)
        runtimes.delete(oldKey)
        run.entry = { ...run.entry, sessionId: newId, key, item: items.get(run.entry.item.id)! }
        runtimes.set(key, run)
        const entries = new Map(store.getState().entries), hosts = new Map(store.getState().hosts), panels = new Map(store.getState().panels)
        entries.delete(oldKey); entries.set(key, run.entry); hosts.delete(oldKey)
        if (panels.get(oldId) === oldKey) { panels.delete(oldId); panels.set(newId, key) }
        // instanceId 与 frame 不变，视图仅重绑几何；旧锚点的撤销不能移除新锚点。
        store.setState({ entries, hosts, panels })
        void deliver(run)
      }
    },
    close(key: string) { const run = runtimes.get(key); if (run) fail(run, 'chat.mcpApp.closed') },
    reopen(key: string) { const run = runtimes.get(key); if (!run || run.entry.phase !== 'failed') return; const { sessionId, item } = run.entry; remove(key); ensure(sessionId, item) },
    wake(key: string) {
      const run = runtimes.get(key)
      if (!run || !live(run) || run.entry.phase !== 'hibernated' || !host.available(run.entry.sessionId)) return
      run.visible = true
      run.lastActiveAt = Date.now()
      patch(run, { instanceId: crypto.randomUUID(), phase: 'loading', errorKey: undefined })
    },
    bindFrame(key: string, frame: HTMLIFrameElement) {
      const run = runtimes.get(key)
      // StrictMode 会重放组件 effect，同一资源只启动一次；换代通过 instanceId 建新 iframe。
      if (!run || !live(run) || run.frame) return
      run.frame = frame
      void start(run, frame)
    },
    registerHost(key: string, mode: McpAppDisplayMode, element: HTMLElement) {
      if (disposed) return () => {}
      const hosts = new Map(store.getState().hosts), binding = { element }
      hosts.set(key, { ...hosts.get(key), [mode]: binding }); store.setState({ hosts })
      return () => {
        // 宿主节点即将被 React 从文档树卸载（含 moveSession 改绑后的旧锚点）；先同步将壳节点迁回保活仓，避免 iframe 断连重载。
        hostEvacuator?.(element)
        if (store.getState().hosts.get(key)?.[mode] !== binding) return
        const next = { ...store.getState().hosts.get(key) }; delete next[mode]
        const hosts = new Map(store.getState().hosts)
        if (Object.keys(next).length) hosts.set(key, next); else hosts.delete(key)
        store.setState({ hosts })
      }
    },
    /** 登记同步撤离钩子：锚点或面板卸载前在布局清理阶段将其中承载的 iframe 壳节点迁回离屏保活仓。 */
    setHostEvacuator(evacuate: (element: HTMLElement) => void) {
      hostEvacuator = evacuate
      return () => { if (hostEvacuator === evacuate) hostEvacuator = undefined }
    },
    setVisible(key: string, visible: boolean) {
      const run = runtimes.get(key)
      if (!run || !live(run)) return
      run.visible = visible
      if (visible) run.lastActiveAt = Date.now()
    },
    setContext(key: string, context: Parameters<Bridge['setHostContext']>[0], visible: boolean) {
      const run = runtimes.get(key)
      if (!run || !live(run)) return
      run.visible = visible
      if (visible) run.lastActiveAt = Date.now()
      if (JSON.stringify(run.context) === JSON.stringify(context)) return
      run.context = context
      if (run.initialized) run.bridge?.setHostContext(context)
    },
    toggle(key: string) { const run = runtimes.get(key); if (run && live(run)) patch(run, { collapsed: !run.entry.collapsed }) },
    reconcile(sessionId: string, messages: readonly Message[], previous: readonly Message[] = messages) {
      const entries = [...runtimes.values()].filter(run => run.entry.sessionId === sessionId)
      if (!entries.length) return
      const items = new Map(messages.flatMap(message => message.blocks?.flatMap(block => block.type === 'tool' && block.item.type === 'mcpToolCall' ? [[block.item.id, block.item] as const] : []) ?? []))
      for (const run of entries) {
        const item = items.get(run.entry.item.id)
        const source = messages.find(message => message.blocks?.some(block => block.type === 'tool' && block.item.id === run.entry.item.id))
          ?? previous.find(message => message.blocks?.some(block => block.type === 'tool' && block.item.id === run.entry.item.id))
        if (source) run.ownerMessageId = source.id
        const owner = run.ownerMessageId ? messages.find(message => message.id === run.ownerMessageId) : undefined
        const downgraded = owner?.blocks?.some(block => block.type === 'tool' && block.item.id === run.entry.item.id && block.item.type !== 'mcpToolCall') === true
        const retrying = owner?.retryState?.status === 'retrying'
        // 轮首补放会暂时清空助手块；消息仍在重建（且非重试丢弃、非降级为报错块）时保留 App，不能因短暂缺块销毁 iframe。
        const rebuilding = !!owner && owner.status === 'streaming' && !downgraded && !retrying
        if (!host.available(sessionId) || (!item && !rebuilding)) remove(run.entry.key)
        else if (item) ensure(sessionId, item)
      }
    },
    dispose() {
      if (disposed) return Promise.resolve()
      disposed = true
      const stopped = [...runtimes.values()].map(stop)
      runtimes.clear(); store.setState({ entries: new Map(), hosts: new Map(), panels: new Map() })
      return Promise.all(stopped).then(() => {})
    },
  }
}
export type ReactMcpApps = ReturnType<typeof createMcpApps>
