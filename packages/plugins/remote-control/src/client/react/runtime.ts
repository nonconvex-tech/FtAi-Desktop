import type { PermissionMode, RemoteControlState, RemotePairingAnswer, RemotePairingMode, RemotePairingRequest } from '../host-types.ts'
import type { TrackingValue } from '@ftai/plugin-sdk-internal/app'

export interface ControlPort {
  watch(handler: (state: RemoteControlState) => void, failed: (error: unknown) => void): () => void
  turnOn(pairing: RemotePairingMode): Promise<void>
  turnOff(): Promise<void>
  setPairing(pairing: RemotePairingMode): Promise<void>
  respondPairing(requestId: string, code: string | null): Promise<RemotePairingAnswer>
  revokeDevice(deviceId: string): Promise<void>
  disconnectConnection(connectionId: number): Promise<boolean>
  setPermissionMode(mode: PermissionMode): Promise<void>
  entryCode(): Promise<string>
}
export type ControlError =
  | { kind: 'connection' | 'permissionSync' | 'permissionSave' | 'setting' }
  | { kind: 'revoke', deviceId: string, deviceName: string }
  | { kind: 'disconnect', connectionId: number, deviceName: string }
/** 「设备」页的视图：`main` 是默认标签「我控制的设备」，`access` 是「允许访问本机」，另两个是页内的接入子页。 */
export type DevicesPageView = 'main' | 'access' | 'add' | 'addServer'
export interface PairingResult {
  request: RemotePairingRequest
  kind: 'mismatch' | 'locked' | 'expired' | 'gone' | 'disconnected'
}
export interface ControlSnapshot {
  identity: string | null
  host: RemoteControlState | null
  /** 二维码区是否展开：只此一处记录，展开时按需拉取小程序码；收起或它不再显示（切走标签、离开页面）时取消。 */
  open: boolean
  /** 「设备」页当前的视图（进应用的前进、后退历史）。 */
  pageView: DevicesPageView
  busy: boolean
  error: ControlError | null
  connectionErrorAt: number | null
  currentPairing: RemotePairingRequest | null
  pairingResult: PairingResult | null
  /** 用户关掉确认框、放到稍后处理的配对请求还有几份没过期（设备页给入口找回，{@link resumePairing}）。 */
  deferredPairings: number
  qr: string | null
  pairing: 'idle' | 'loading' | 'failed'
}

/** 一个插件实例仅持有一份状态流；视图重挂不重连，主体或命名空间更换立即撤掉旧驱动权。 */
export function createRemoteControl(
  invalidate: () => void,
  warn: (message: string, error?: unknown) => void,
  /** 埋点：开关、配对方式、配对答复与移除设备，都在宿主确认之后报。 */
  track: (name: string, properties?: Record<string, TrackingValue>) => void = () => {},
) {
  let state: ControlSnapshot = {
    identity: null,
    host: null,
    open: false,
    pageView: 'main',
    busy: false,
    error: null,
    connectionErrorAt: null,
    currentPairing: null,
    pairingResult: null,
    deferredPairings: 0,
    qr: null,
    pairing: 'idle',
  }
  let disposed = false,
    port: ControlPort | undefined,
    stop: (() => void) | undefined,
    generation = 0,
    pair = 0,
    operation = 0
  let mode: PermissionMode = 'autoReview',
    modeReady = false,
    pushedMode: PermissionMode | null = null
  let remember: (value: PermissionMode) => Promise<void> = async () => {}
  let modeWrites = Promise.resolve(),
    modeRequest = 0,
    echoes: PermissionMode[] = []
  const listeners = new Set<() => void>()
  const answered = new Set<string>()
  /** 放到稍后处理的请求：不再自己弹出，过期前仍可从设备中心找回；宿主那边仍是待确认，不算答复。 */
  const deferred = new Set<string>()
  let expiry: ReturnType<typeof setTimeout> | undefined
  /** 正在进行的这次打开要停在哪个视图；null 时按默认。 */
  let landing: DevicesPageView | null = null
  let answering: { id: number, request: RemotePairingRequest, token: number } | null = null,
    answer = 0
  const valid = (token: number) => !disposed && token === generation
  function publish(next: Partial<ControlSnapshot>) {
    if (disposed) return
    const before = drivers()
    state = { ...state, ...next }
    for (const listener of listeners) listener()
    // 驱动权由注册表读取，变化时通知它重读。
    if (before !== drivers()) invalidate()
  }
  function drivers() {
    return state.identity &&
      state.host?.connection === 'connected'
      ? JSON.stringify(state.host.drivenSessionIds)
      : '[]'
  }
  function clear() {
    generation++
    pair++
    operation++
    modeRequest++
    clearTimeout(expiry)
    answered.clear()
    deferred.clear()
    answering = null
    stop?.()
    stop = undefined
    pushedMode = null
    echoes = []
    publish({ host: null, currentPairing: null, pairingResult: null, deferredPairings: 0, busy: false, error: null, connectionErrorAt: null, qr: null, pairing: 'idle' })
  }
  function pushMode(value: PermissionMode) {
    if (!port || !state.identity || !modeReady || disposed) return
    const owner = port,
      token = generation,
      request = ++modeRequest
    pushedMode = value
    // 新默认值可覆盖尚未发出的旧值；已交给宿主的操作按顺序完成，不跨命名空间重发。
    modeWrites = modeWrites
      .catch(() => {})
      .then(async () => {
        if (!valid(token) || owner !== port || request !== modeRequest) return
        try {
          if (echoes.at(-1) !== value) echoes.push(value)
          await owner.setPermissionMode(value)
          if (valid(token) && request === modeRequest && state.error?.kind === 'permissionSync') publish({ error: null })
        } catch (error) {
          if (valid(token) && request === modeRequest) {
            pushedMode = null
            publish({ error: { kind: 'permissionSync' } })
            warn('failed to tell host the default permission mode', error)
          }
        }
      })
  }
  async function pairing() {
    const host = state.host
    const request = ++pair,
      token = generation,
      owner = port
    publish({ qr: null, pairing: 'idle' })
    if (
      !owner ||
      !state.identity ||
      !state.open ||
      host?.connection !== 'connected' ||
      !host.serverId
    )
      return
    publish({ pairing: 'loading' })
    try {
      // 宿主已返回小程序码图片，不再把链接编码成另一张二维码。
      const data = await owner.entryCode()
      if (valid(token) && request === pair) publish({ qr: data, pairing: 'idle' })
    } catch (error) {
      if (valid(token) && request === pair) {
        publish({ qr: null, pairing: 'failed' })
        warn('failed to create pairing QR code', error)
      }
    }
  }
  function receive(next: RemoteControlState, token: number) {
    if (!valid(token)) return
    const previous = state.host
    // 复制宿主快照，消费方不能持有可变数组；状态与驱动权在同一次发布中推进。
    const host = {
      ...next,
      localDevice: next.localDevice ? { ...next.localDevice } : { name: '', os: '', arch: '', appVersion: '', localIp: null, unattended: false },
      connectedAt: next.connectedAt ?? null,
      drivenSessionIds: [...(next.drivenSessionIds ?? [])],
      activeConnections: (next.activeConnections ?? []).map(item => ({ ...item })),
      pairingRequests: (next.pairingRequests ?? []).map(request => ({ ...request })),
      trustedDevices: (next.trustedDevices ?? []).map(device => ({ ...device })),
    }
    // 已答复请求在宿主回显消失前保留，避免闪回；只在本代快照中剪枝。
    for (const id of answered) if (id !== state.currentPairing?.requestId && !next.pairingRequests.some(request => request.requestId === id)) answered.delete(id)
    for (const id of deferred) if (!next.pairingRequests.some(request => request.requestId === id)) deferred.delete(id)
    updatePairing(host)
    // 写入返回和状态流是两条异步路径：旧回声可能晚于下一次写入。
    // 流按宿主顺序交付，合并快照可跳过中间值；只消费已经发出、尚未观察到的回声。
    const echoIndex = next.permissionMode === null ? -1 : echoes.indexOf(next.permissionMode)
    const echoed = echoIndex >= 0
    if (echoed) echoes.splice(0, echoIndex + 1)
    else if (next.permissionMode !== null && next.permissionMode !== previous?.permissionMode) echoes = []
    if (next.permissionMode === null) pushMode(mode)
    else if (
      next.permissionMode !== previous?.permissionMode &&
      next.permissionMode !== pushedMode &&
      next.permissionMode !== mode &&
      !echoed
    ) {
      pushedMode = next.permissionMode
      const incoming = next.permissionMode
      mode = incoming
      void remember(incoming).catch((error) => {
        if (valid(token)) {
          publish({ error: { kind: 'permissionSave' } })
          warn('failed to remember remote default permission mode', error)
        }
      })
    }
    if (previous?.serverId !== next.serverId || previous?.connection !== next.connection) void pairing()
  }
  function updatePairing(host = state.host) {
    clearTimeout(expiry)
    const now = Date.now(), previous = state.currentPairing, previousHost = state.host
    const connected = !!(state.identity && host?.connection === 'connected')
    const pending = connected
      ? host.pairingRequests.filter(request => !answered.has(request.requestId) && request.expiresAt > now)
      : []
    let result = state.pairingResult, currentPairing: RemotePairingRequest | null = null
    // 验证期间保留当前设备，既能显示提交进度，也不会让下一台设备抢先替换弹窗。
    if (answering) {
      const active = answering.request
      if (answering.token !== generation) answering = null
      else if (!connected || active.expiresAt <= now) {
        const kind = !connected ? 'disconnected' : 'expired'
        answering = null
        answered.add(active.requestId)
        result ??= { request: active, kind }
      } else if (!result) currentPairing = active
    }
    if (!answering && !result) {
      // 未主动答复的请求消失时必须留下结果；用户关闭说明后才展示队列中的下一项。
      if (previous && !answered.has(previous.requestId) && !pending.some(request => request.requestId === previous.requestId)) {
        const kind = !connected ? 'disconnected' : previous.expiresAt <= now ? 'expired' : 'gone'
        answered.add(previous.requestId)
        result = { request: previous, kind }
      } else currentPairing = pending.find(request => !deferred.has(request.requestId)) ?? null
    }
    const deferredPairings = pending.filter(request => deferred.has(request.requestId)).length
    const connectionErrorAt = host?.connection === 'errored'
      ? previousHost?.connection === 'errored' ? state.connectionErrorAt ?? now : now
      : null
    const error = host?.connection === 'connected' && state.error?.kind === 'connection' ? null : state.error
    publish({ host, currentPairing, pairingResult: result, deferredPairings, connectionErrorAt, error })
    // 计时器只决定本地展示，是否仍能批准由宿主再判；提交中的请求也必须独立计时。
    const deadlines = pending.map(request => request.expiresAt)
    if (answering) deadlines.push(answering.request.expiresAt)
    if (!result && deadlines.length) expiry = setTimeout(() => updatePairing(), Math.max(1, Math.min(...deadlines) - now))
  }
  /**
   * 答复配对请求：输入的验证码，或 null 表示拒绝；验证码由宿主比对。验证完成前保留当前请求，
   * 失败、过期或失效先展示所属设备的结果，关闭后才轮到下一项。
   */
  async function respondPairing(request: RemotePairingRequest, code: string | null): Promise<RemotePairingAnswer> {
    const owner = port, token = generation
    // 闭包必须仍属于正在展示的那一份请求；旧弹窗的关闭与迟到结果不能作用于下一项。
    if (disposed || !owner || !state.identity || state.currentPairing !== request || answering) return 'gone'
    if (request.expiresAt <= Date.now()) {
      answered.add(request.requestId)
      track('pairing.answer', { result: 'expired' })
      publish({ pairingResult: { request, kind: 'expired' } })
      updatePairing()
      return 'gone'
    }
    answered.add(request.requestId)
    if (code === null) {
      updatePairing()
      try {
        const answer = await owner.respondPairing(request.requestId, code)
        if (!valid(token)) return 'gone'
        track('pairing.answer', { result: answer })
        return answer
      } catch (error) {
        if (valid(token)) warn('failed to answer a pairing request', error)
        return 'gone'
      }
    }
    const id = ++answer
    answering = { id, request, token }
    updatePairing()
    try {
      const result = await owner.respondPairing(request.requestId, code)
      if (!valid(token) || answering?.id !== id) return 'gone'
      answering = null
      track('pairing.answer', { result })
      if (result === 'mismatch' || result === 'locked' || result === 'gone')
        publish({ pairingResult: { request, kind: result } })
      updatePairing()
      return result
    } catch (error) {
      if (valid(token) && answering?.id === id) {
        answering = null
        publish({ pairingResult: { request, kind: 'gone' } })
        updatePairing()
        warn('failed to answer a pairing request', error)
      }
      return 'gone'
    }
  }
  function connect() {
    if (!port || !state.identity || !modeReady || disposed) return
    const owner = port,
      token = generation
    // 能不能用由远程开关决定（不能用时整个插件停用），这里直接订阅宿主的快照。
    stop = owner.watch(
      (next) => receive(next, token),
      (error) => {
        if (!valid(token)) return
        pair++
        clearTimeout(expiry)
        // 状态流暂时失败时保留最后的设备与入口，只降级为连接异常；驱动权和旧配对请求立即失效。
        const host = state.host ? { ...state.host, connection: 'errored' as const, connectedAt: null, drivenSessionIds: [], activeConnections: [], pairingRequests: [] } : null
        publish({ qr: null, pairing: 'idle', error: { kind: 'connection' }, connectionErrorAt: Date.now() })
        updatePairing(host)
        warn('state stream failed', error)
      },
    )
  }
  /** `done` 在宿主确认之后、仍是同一代时调用（埋点用）。 */
  async function run(action: (owner: ControlPort) => Promise<void>, failure: ControlError, done?: () => void) {
    if (disposed || !port || !state.identity || state.busy) return
    const token = generation,
      request = ++operation,
      owner = port
    publish({ busy: true, error: null })
    let succeeded = false
    try {
      await action(owner)
      succeeded = true
    } catch (error) {
      if (valid(token) && request === operation) {
        publish({ error: failure })
        warn('operation failed', error)
      }
    } finally {
      if (valid(token) && request === operation) publish({ busy: false })
    }
    if (succeeded && valid(token)) done?.()
  }
  function setOpen(open: boolean) {
    // 状态还没收到时没有可展开的二维码区
    if (disposed || (open && !state.host)) return
    pair++
    publish({ open, qr: null, pairing: 'idle' })
    if (open) void pairing()
  }
  /** 切换「设备」页的视图；默认通知核心以写入前进、后退历史。 */
  function setPageView(pageView: DevicesPageView, options?: { notify?: boolean }) {
    if (disposed || state.pageView === pageView) return
    publish({ pageView })
    if (options?.notify !== false) invalidate()
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setIdentity(identity: string | null) {
      if (disposed || identity === state.identity) return
      clear()
      publish({ identity, open: false, pageView: 'main' })
      connect()
    },
    setPageView,
    /** 设备页被打开（视图的 onOpen）：默认停在「我控制的设备」，上次停的标签与子页不保留；接入服务器的向导还开着时回到向导。 */
    enterPage() {
      if (landing) setPageView(landing)
      else if (state.pageView !== 'addServer') setPageView('main')
    },
    /** 打开设备页并停在「允许访问本机」。在 onOpen 里就位，后退一步回到来处，不经过另一个标签。 */
    openAccess(openView: () => boolean) {
      landing = 'access'
      try {
        openView()
      } finally {
        landing = null
      }
    },
    setPreference(value: PermissionMode, ready: boolean, write: typeof remember) {
      if (disposed) return
      const wasReady = modeReady
      mode = value
      modeReady = ready
      remember = write
      if (!wasReady && ready) connect()
      else if (ready && state.host && value !== pushedMode) pushMode(value)
    },
    bind(next: ControlPort) {
      if (disposed) return () => {}
      clear()
      port = next
      connect()
      return () => {
        if (port === next) {
          clear()
          port = undefined
        }
      }
    },
    setOpen,
    retryQr() {
      if (state.pairing === 'failed') void pairing()
    },
    /** 收起设置类或断开连接类的错误。 */
    dismissError() {
      if (!disposed && (state.error?.kind === 'setting' || state.error?.kind === 'disconnect') && !state.busy) publish({ error: null })
    },
    retry() {
      const failure = state.error
      if (!failure || state.busy) return
      if (failure.kind === 'revoke') void run((owner) => owner.revokeDevice(failure.deviceId), failure, () => track('device.revoke'))
      else if (failure.kind === 'disconnect') void run(async (owner) => { await owner.disconnectConnection(failure.connectionId) }, failure, () => track('connection.disconnect'))
      else if (failure.kind === 'permissionSync') pushMode(mode)
      else if (failure.kind === 'permissionSave') {
        const value = mode
        void run(async () => { await remember(value) }, failure)
      }
    },
    /**
     * 放到稍后处理（关掉确认框：Esc、点遮罩、右上角）：不拒绝，那台设备仍在等；过期前可从设备中心找回，过期了它重新发起即可。
     * 只有点「拒绝」才拒绝，误触不会把自己的设备拒掉。验证中的不能放下。
     */
    deferPairing(request: RemotePairingRequest) {
      if (disposed || state.currentPairing !== request || answering) return
      deferred.add(request.requestId)
      updatePairing()
    },
    /** 找回放到稍后处理的配对请求：按到达的先后重新弹出。 */
    resumePairing() {
      if (disposed || !deferred.size) return
      deferred.clear()
      updatePairing()
    },
    dismissPairingResult() {
      if (disposed || !state.pairingResult) return
      publish({ pairingResult: null })
      updatePairing()
    },
    respondPairing,
    /**
     * 开启：打开「功能与插件」里这一行的开关，同时存下配对方式（导航栏给的是设置里现在的那个）。结果以宿主推回的状态为准，
     * 失败只提示。成功时返回 true（调用方据此接着显示扫码页）。
     */
    async turnOn(pairing: RemotePairingMode) {
      let done = false
      await run((owner) => owner.turnOn(pairing), { kind: 'setting' }, () => {
        done = true
        track('enable.toggle', { enabled: true, pairing })
      })
      return done
    },
    /** 关闭：关上同一个开关，连着的手机随即断开。设备中心与「功能与插件」页改的是同一份。 */
    turnOff() {
      return run((owner) => owner.turnOff(), { kind: 'setting' }, () => track('enable.toggle', { enabled: false }))
    },
    /** 配对方式是普通设置：关着时也能改，开着时当场生效。 */
    setPairing(pairing: RemotePairingMode) {
      return run((owner) => owner.setPairing(pairing), { kind: 'setting' }, () => track('pairing.change', { pairing }))
    },
    revokeDevice(deviceId: string) {
      const device = state.host?.trustedDevices.find(device => device.deviceId === deviceId)
      if (!device) return Promise.resolve()
      return run((owner) => owner.revokeDevice(deviceId), { kind: 'revoke', deviceId, deviceName: device.deviceName }, () => track('device.revoke'))
    },
    /** 主动断开某条活跃控制端连接（不撤销永久配对）。 */
    disconnectConnection(connectionId: number) {
      const conn = state.host?.activeConnections.find(item => item.connectionId === connectionId)
      if (!conn) return Promise.resolve()
      return run(
        async (owner) => { await owner.disconnectConnection(connectionId) },
        { kind: 'disconnect', connectionId, deviceName: conn.deviceName },
        () => track('connection.disconnect'),
      )
    },
    drives(sessionId: string) {
      return !disposed && drivers() !== '[]' && !!state.host?.drivenSessionIds.includes(sessionId)
    },
    dispose() {
      if (disposed) return
      clear()
      disposed = true
      port = undefined
      listeners.clear()
    },
  }
}
export type RemoteControlRuntime = ReturnType<typeof createRemoteControl>
