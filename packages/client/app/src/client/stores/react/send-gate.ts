import { onRemoteDevice } from '@/lib/session-location'
import { createStore } from 'zustand/vanilla'
import type { ComposerSendRequest } from '@ftai/plugin-sdk/features'
import { runBeforeSendHooks } from '@/lib/before-send'
import { logger } from '@/lib/logger'
import type { FeatureRegistry } from './features'
import type { ReactWorkspace } from './workspace'

/** 等待属于会话与注册代际；用户取消立即结束，晚到的插件 Promise 不再触发发送。 */
export function createSendGate(workspace: ReactWorkspace) {
  const store = createStore(() => ({ sessions: new Set<string>() }))
  const pending = new Map<string, AbortController>()
  let registry: FeatureRegistry | undefined,
    disposed = false
  function cancel(id: string) {
    const controller = pending.get(id)
    controller?.abort()
    return !!controller
  }
  return {
    store,
    cancel,
    cancelAll() { for (const controller of pending.values()) controller.abort() },
    registry: () => registry,
    attach(value: FeatureRegistry) {
      registry = value
      return () => {
        if (registry === value) {
          registry = undefined
          for (const controller of pending.values()) controller.abort()
        }
      }
    },
    async pass(id: string, kind: ComposerSendRequest['kind']) {
      const session = workspace.getSession(id),
        source = registry
      if (disposed || !session || session.archived || pending.has(id))
        return 'cancel' as const
      // 插件的后端在本机：远程设备上的会话不经插件的发送前钩子（lib/session-location.ts）
      if (onRemoteDevice(session)) return 'proceed' as const
      const registrations =
        source?.store
          .getState()
          .registrations.filter(
            ({ feature }) => feature.composer?.beforeSend,
          ) ?? []
      if (!registrations.length) return 'proceed' as const
      const controller = new AbortController()
      pending.set(id, controller)
      store.setState({ sessions: new Set(pending.keys()) })
      const unlisten = source!.store.subscribe((state) => {
        if (
          registrations.some(
            (registration) => !state.registrations.includes(registration),
          )
        )
          controller.abort()
      })
      const unwatch = workspace.store.subscribe((state) => {
        const next = state.sessions.get(id)
        if (!next || next.archived) controller.abort()
      })
      try {
        return await runBeforeSendHooks(
          registrations.map(({ feature }) => ({
            id: feature.id,
            beforeSend: feature.composer!.beforeSend!.bind(feature.composer),
          })),
          {
            session: {
              sessionId: id,
              isNew: !!session.pending,
              isSideChat: session.ephemeralKind === 'sideChat',
            },
            kind,
          },
          controller.signal,
          (featureId, error) =>
            logger.warn('[react:send] beforeSend failed', {
              featureId,
              sessionId: id,
              error,
            }),
        )
      } finally {
        unlisten()
        unwatch()
        if (pending.get(id) === controller) pending.delete(id)
        if (!disposed) store.setState({ sessions: new Set(pending.keys()) })
      }
    },
    dispose() {
      disposed = true
      for (const controller of pending.values()) controller.abort()
      pending.clear()
      registry = undefined
      store.setState({ sessions: new Set() })
    },
  }
}
