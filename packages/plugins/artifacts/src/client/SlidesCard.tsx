import { useEffect, useMemo, useState } from 'react'
import {
  Button,
  ChatSummaryRow,
  ChatSummarySection,
  useChat,
  useMessages,
  useSidePanel,
} from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  useSessionActivity,
  type ChatTurnToolCall,
  type SessionActivity,
} from '@ftai/plugin-sdk-internal/app'
import { IconFileText, IconPresentation } from '@tabler/icons-react'
import type { ArtifactSummary } from '../types.ts'
import type { ArtifactsClientBridge } from './remote-store.ts'
import type { ArtifactTabData } from './workspace/tab-data.ts'

export interface SlidesCardData {
  readonly id: string
  readonly title: string
  readonly type: string
  readonly slideCount?: number
}

/** 从会话活动中的 `artifact_create` / `artifact_write` 工具调用提取产物摘要作为即时补充来源。 */
function extractArtifactsFromActivity(activity: readonly SessionActivity[]): Map<string, ArtifactSummary> {
  const map = new Map<string, ArtifactSummary>()
  for (const item of activity) {
    if (item.kind !== 'tool' || item.status !== 'completed' || !item.output) continue
    if (item.tool !== 'artifact_create' && item.tool !== 'artifact_write') continue
    try {
      const parsed = JSON.parse(item.output) as Record<string, unknown>
      if (typeof parsed.id !== 'string' || !parsed.id || parsed.error) continue
      const existing = map.get(parsed.id)
      const title = typeof parsed.title === 'string' && parsed.title.trim()
        ? parsed.title.trim()
        : existing?.title ?? 'Slides'
      const type = typeof parsed.type === 'string' ? parsed.type : existing?.type ?? 'slides'
      const version = typeof parsed.version === 'number' ? parsed.version : existing?.version ?? 1
      map.set(parsed.id, {
        id: parsed.id,
        type,
        title,
        version,
        slideCount: existing?.slideCount ?? 0,
        updatedAt: existing?.updatedAt ?? new Date().toISOString(),
      })
    } catch {
      // 忽略非 JSON 输出
    }
  }
  return map
}

/** 从一轮工具调用中提取本轮新建或更新过的文档产物（按首次出现顺序去重）。 */
function extractTurnArtifacts(tools: readonly ChatTurnToolCall[]): SlidesCardData[] {
  const byId = new Map<string, SlidesCardData>()
  for (const item of tools) {
    if (item.status !== 'completed' || !item.output) continue
    if (item.tool !== 'artifact_create' && item.tool !== 'artifact_write') continue
    try {
      const parsed = JSON.parse(item.output) as Record<string, unknown>
      if (typeof parsed.id !== 'string' || !parsed.id || parsed.error) continue
      const existing = byId.get(parsed.id)
      const title =
        typeof parsed.title === 'string' && parsed.title.trim()
          ? parsed.title.trim()
          : existing?.title ?? 'Slides'
      const type =
        typeof parsed.type === 'string' && parsed.type.trim()
          ? parsed.type.trim()
          : existing?.type ?? 'slides'
      byId.set(parsed.id, {
        id: parsed.id,
        title,
        type,
      })
    } catch {
      // 忽略非 JSON 输出
    }
  }
  return [...byId.values()]
}

export function createSlidesCards(deps: {
  readonly bridge: ArtifactsClientBridge
  readonly messages: MessageScope
}) {
  const { bridge, messages: scope } = deps

  /** 聊天区摘要卡片区块：列出当前会话关联的 Slides 产物，点击在右栏唤起播放器。 */
  function ChatSummary({ sessionId }: { sessionId: string }) {
    const { t, n } = useMessages(scope)
    const panels = useSidePanel()
    const activity = useSessionActivity(sessionId)
    const [remoteItems, setRemoteItems] = useState<ArtifactSummary[]>([])

    useEffect(() => {
      let active = true
      const refresh = () => {
        if (!bridge.isConnected()) return
        void bridge.listBySession(sessionId).then(
          (list) => {
            if (active) setRemoteItems(list)
          },
          () => {},
        )
      }
      refresh()
      const offConn = bridge.subscribeConnection(refresh)
      const offEvents = bridge.subscribeEvents((event) => {
        if (event.kind === 'artifact/comments-changed') return
        if (event.kind === 'artifact/deleted') {
          if (!event.sessionId || event.sessionId === sessionId) refresh()
          return
        }
        if (event.artifact.sessionId === sessionId) refresh()
      })
      return () => {
        active = false
        offConn()
        offEvents()
      }
    }, [sessionId])

    const items = useMemo(() => {
      const merged = new Map<string, ArtifactSummary>()
      for (const item of remoteItems) merged.set(item.id, item)
      for (const [id, fallback] of extractArtifactsFromActivity(activity)) {
        if (!merged.has(id)) merged.set(id, fallback)
      }
      return [...merged.values()]
    }, [remoteItems, activity])

    if (items.length === 0) return null

    const openArtifact = (item: ArtifactSummary) => {
      bridge.rememberTitle(item.id, item.title)
      panels.openFeatureTab('artifacts', 'side', {
        artifactId: item.id,
        type: item.type,
        title: item.title,
      } satisfies ArtifactTabData)
    }

    return (
      <ChatSummarySection title={t('summary.title')} count={n(items.length)}>
        {items.map((item) => {
          const isDoc = item.type === 'document'
          return (
            <ChatSummaryRow
              key={item.id}
              icon={isDoc ? IconFileText : IconPresentation}
              label={item.title}
              meta={
                item.slideCount > 0
                  ? t(isDoc ? 'summary.sectionCount' : 'summary.slideCount', { count: n(item.slideCount) })
                  : t('summary.generating')
              }
              onClick={() => openArtifact(item)}
            />
          )
        })}
      </ChatSummarySection>
    )
  }

  /** 对话消息流内的文档产物入口卡片（按类型展示幻灯片或文档样式，与原生文件产物卡视觉规范统一）。 */
  function SlidesCard({ data }: { data: SlidesCardData }) {
    const { t, n } = useMessages(scope)
    const panels = useSidePanel()
    const isDoc = data.type === 'document'
    const Icon = isDoc ? IconFileText : IconPresentation

    const handleOpen = () => {
      bridge.rememberTitle(data.id, data.title)
      panels.openFeatureTab('artifacts', 'side', {
        artifactId: data.id,
        type: data.type,
        title: data.title,
      } satisfies ArtifactTabData)
    }

    return (
      <section className="overflow-hidden rounded-surface border border-border/70 bg-background">
        <div className="flex items-center gap-3 px-3 py-3">
          <div className="flex size-9 shrink-0 items-center justify-center text-primary">
            <Icon className="size-4" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground">{data.title}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(isDoc ? 'card.typeDocument' : 'card.typeSlides')}
              {typeof data.slideCount === 'number' && data.slideCount > 0
                ? ` · ${t(isDoc ? 'summary.sectionCount' : 'summary.slideCount', { count: n(data.slideCount) })}`
                : ''}
            </p>
          </div>
          <Button variant="outline" size="xs" className="shrink-0" onClick={handleOpen}>
            {t(isDoc ? 'card.openDocument' : 'card.open')}
          </Button>
        </div>
      </section>
    )
  }

  /** 助手每轮回复下方的 Slides 产物卡片：从本轮工具调用提取产物，并实时同步最新标题与页数。 */
  function TurnSlidesCards({
    sessionId,
    tools,
  }: {
    readonly sessionId: string
    readonly tools: readonly ChatTurnToolCall[]
  }) {
    const turnItems = useMemo(() => extractTurnArtifacts(tools), [tools])
    const [liveById, setLiveById] = useState<ReadonlyMap<string, ArtifactSummary>>(new Map())
    const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(new Set())

    useEffect(() => {
      if (turnItems.length === 0) return
      let active = true
      const refresh = () => {
        if (!bridge.isConnected() || !sessionId) return
        void bridge.listBySession(sessionId).then(
          (list) => {
            if (!active) return
            const next = new Map<string, ArtifactSummary>()
            for (const item of list) next.set(item.id, item)
            setLiveById(next)
          },
          () => {},
        )
      }
      refresh()
      const offConn = bridge.subscribeConnection(refresh)
      const offEvents = bridge.subscribeEvents((event) => {
        if (event.kind === 'artifact/comments-changed') return
        if (event.kind === 'artifact/deleted') {
          setDeletedIds((prev) => new Set([...prev, event.artifactId]))
          return
        }
        if (turnItems.some((item) => item.id === event.artifact.id)) {
          setLiveById((prev) => {
            const next = new Map(prev)
            next.set(event.artifact.id, {
              id: event.artifact.id,
              type: event.artifact.type,
              title: event.artifact.title,
              version: event.artifact.version,
              slideCount: event.slideCount,
              ...(event.artifact.sessionId ? { sessionId: event.artifact.sessionId } : {}),
              updatedAt: event.artifact.updatedAt,
            })
            return next
          })
        }
      })
      return () => {
        active = false
        offConn()
        offEvents()
      }
    }, [sessionId, turnItems])

    if (turnItems.length === 0) return null

    const visible = turnItems.filter((item) => !deletedIds.has(item.id))
    if (visible.length === 0) return null

    return (
      <>
        {visible.map((item) => {
          const live = liveById.get(item.id)
          return (
            <SlidesCard
              key={item.id}
              data={{
                id: item.id,
                type: live?.type ?? item.type,
                title: live?.title ?? bridge.cachedTitle(item.id) ?? item.title,
                ...(live ? { slideCount: live.slideCount } : {}),
              }}
            />
          )
        })}
      </>
    )
  }

  /** 零渲染全局监听：模型调用 `artifact_create` 时自动在当前会话右侧栏打开对应 Slides 标签。 */
  function AutoOpenListener() {
    const chat = useChat()
    const panels = useSidePanel()

    useEffect(() => {
      return bridge.subscribeEvents((event) => {
        if (event.kind !== 'artifact/created') return
        const activeHostSessionId = chat.hostSessionId ?? chat.sessionId
        if (event.artifact.sessionId && activeHostSessionId && event.artifact.sessionId !== activeHostSessionId) {
          return
        }
        panels.openFeatureTab('artifacts', 'side', {
          artifactId: event.artifact.id,
          type: event.artifact.type,
          title: event.artifact.title,
        } satisfies ArtifactTabData)
      })
    }, [chat, panels])

    return null
  }

  return { ChatSummary, SlidesCard, TurnSlidesCards, AutoOpenListener }
}
