/**
 * 共享给被控设备的本机能力：镜像宿主推来的授权与调用记录，改动只请求宿主、结果以它推回的为准。共享设置弹窗开在哪台设备上也
 * 记在这里（设备页打开，弹窗在全局浮层里画）。
 */
import type { LocalizedText, RemotePeerCall, RemotePeerDevice, RemotePeerTools } from '../host-types.ts'

export interface PeerSharingPort {
  watch(handler: (tools: RemotePeerTools) => void, failed: (error: unknown) => void): () => void
  setShare(serverId: string, capabilityId: string, enabled: boolean): Promise<void>
}

export interface PeerSharingSnapshot {
  /** 宿主还没推来、或状态流断开时为 null。 */
  tools: RemotePeerTools | null
  /** 正在设置哪台设备。 */
  serverId: string | null
  /** 正在保存的能力。 */
  saving: string | null
  failed: boolean
}

/** 同一台设备接连用同一项能力时，隔多久没有新的调用才再提示一次。 */
export const NOTICE_QUIET_MS = 3000

export function textOf(text: LocalizedText, locale: string) {
  return locale === 'zh-CN' ? text.zh : text.en
}

/** 还没打开过共享、也没连着的设备宿主不列出，按没有共享处理。 */
export function deviceOf(tools: RemotePeerTools, serverId: string): RemotePeerDevice {
  return tools.devices.find((device) => device.serverId === serverId)
    ?? { serverId, connected: false, supported: false, identityChanged: false, shared: [] }
}

/**
 * 挑出该提示的调用。第一份状态里的是以前的，不提示；模型会并行、接连地查，连着的几次合成一次；没有授权而被拒的没有读到
 * 数据，不提示。
 */
export function createCallNotices() {
  let seen: number | null = null
  const last = new Map<string, number>()
  return (calls: readonly RemotePeerCall[]): RemotePeerCall[] => {
    const known = seen
    seen = calls.reduce((id, call) => Math.max(id, call.id), -1)
    // 宿主重启后编号从头来：同样当作第一份
    if (known === null || seen < known) return []
    return calls
      .filter((call) => call.id > known && call.status !== 'denied')
      .sort((a, b) => a.id - b.id)
      .filter((call) => {
        const key = JSON.stringify([call.serverId, call.capabilityId])
        const before = last.get(key)
        last.set(key, call.startedAt)
        return before === undefined || call.startedAt - before > NOTICE_QUIET_MS
      })
  }
}

export function createPeerSharing(warn: (message: string, error?: unknown) => void) {
  const initial: PeerSharingSnapshot = { tools: null, serverId: null, saving: null, failed: false }
  let state = initial,
    port: PeerSharingPort | undefined,
    stop: (() => void) | undefined,
    // 换了宿主连接或关掉弹窗之后，迟到的结果不再写进来
    operation = 0
  const listeners = new Set<() => void>()
  const callListeners = new Set<(call: RemotePeerCall) => void>()
  function publish(next: Partial<PeerSharingSnapshot>) {
    state = { ...state, ...next }
    for (const listener of listeners) listener()
  }
  function unbind() {
    stop?.()
    stop = port = undefined
    operation++
    publish({ tools: null, saving: null, failed: false })
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** 有设备开始使用本机的能力，已按 {@link createCallNotices} 合并。 */
    onCall(listener: (call: RemotePeerCall) => void) {
      callListeners.add(listener)
      return () => { callListeners.delete(listener) }
    },
    bind(next: PeerSharingPort) {
      unbind()
      port = next
      const notable = createCallNotices()
      stop = next.watch(
        (tools) => {
          publish({ tools })
          for (const call of notable(tools.calls)) for (const listener of callListeners) listener(call)
        },
        (error) => {
          warn('shared capability stream failed', error)
          publish({ tools: null })
        },
      )
      return () => { if (port === next) unbind() }
    },
    open(serverId: string) {
      operation++
      publish({ serverId, saving: null, failed: false })
    },
    close() {
      operation++
      publish({ serverId: null, saving: null, failed: false })
    },
    async setShare(capabilityId: string, enabled: boolean) {
      const { serverId, saving } = state
      if (!port || serverId === null || saving !== null) return
      const token = ++operation
      publish({ saving: capabilityId, failed: false })
      try {
        await port.setShare(serverId, capabilityId, enabled)
        if (token === operation) publish({ saving: null })
      } catch (error) {
        warn('failed to change a shared capability', error)
        if (token === operation) publish({ saving: null, failed: true })
      }
    },
    dispose() {
      unbind()
      listeners.clear()
      callListeners.clear()
    },
  }
}
export type PeerSharing = ReturnType<typeof createPeerSharing>
