import { useCallback, useEffect, useRef, useState } from 'react'
import { useSidePanel, type AppLogger } from '@ftai/plugin-sdk/app'
import type { ArtifactMeta } from '../../types.ts'
import type { ArtifactsClientBridge } from '../remote-store.ts'
import type { ArtifactTabData } from './tab-data.ts'

export type ArtifactLoadError = 'not-found' | 'failed'

/**
 * 读一份产物的快照，并在连接恢复、产物被创建/更新/改名时重读；产物被删时转为找不到。
 * 重读并发时只采纳最后一次请求的结果，避免较早的慢请求把新内容盖回旧版本。
 * 读到后同步标签标题（标签数据随右栏保存，重启后先显示它）。
 */
export function useArtifactSnapshot<S extends { readonly meta: ArtifactMeta }>(options: {
  readonly bridge: ArtifactsClientBridge
  readonly logger: AppLogger
  readonly artifactId: string
  readonly tabId: string
  readonly read: (artifactId: string) => Promise<S>
  readonly invalidate: () => void
  readonly onLoaded?: (snapshot: S) => void
}) {
  const { bridge, logger, artifactId, tabId } = options
  const panels = useSidePanel()
  const [snapshot, setSnapshot] = useState<S | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<ArtifactLoadError | null>(null)
  const sequenceRef = useRef(0)
  const latest = useRef({ options, panels })
  latest.current = { options, panels }

  const reload = useCallback(async () => {
    if (!bridge.isConnected()) return
    const sequence = ++sequenceRef.current
    try {
      const next = await latest.current.options.read(artifactId)
      if (sequence !== sequenceRef.current) return
      setSnapshot(next)
      setError(null)
      latest.current.options.invalidate()
      latest.current.panels.updateFeatureTab<ArtifactTabData>('artifacts', tabId, (prev) =>
        prev.title === next.meta.title ? prev : { ...prev, title: next.meta.title },
      )
      latest.current.options.onLoaded?.(next)
    } catch (cause) {
      if (sequence !== sequenceRef.current) return
      const code = (cause as { code?: string } | null)?.code
      logger.warn('load artifact snapshot failed', { artifactId, error: cause })
      setError(code === 'ftai-artifacts/not-found' ? 'not-found' : 'failed')
    } finally {
      if (sequence === sequenceRef.current) setLoading(false)
    }
  }, [artifactId, bridge, logger, tabId])

  useEffect(() => {
    setLoading(true)
    setError(null)
    void reload()
    const offConnection = bridge.subscribeConnection(() => {
      // 断开时保留已显示的快照，废弃旧连接的在途读取；下次订阅就绪后无条件补读。
      if (bridge.isConnected()) void reload()
      else sequenceRef.current++
    })
    const offEvents = bridge.subscribeEvents((event) => {
      if (event.kind === 'artifact/deleted') {
        if (event.artifactId === artifactId) {
          sequenceRef.current++
          setLoading(false)
          setError('not-found')
        }
        return
      }
      if (event.kind === 'artifact/comments-changed') return
      if (event.artifact.id === artifactId) void reload()
    })
    return () => {
      sequenceRef.current++
      offConnection()
      offEvents()
    }
  }, [artifactId, bridge, reload])

  return { snapshot, loading, error, reload }
}
