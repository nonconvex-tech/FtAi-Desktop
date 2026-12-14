import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useChat, useMessages, useShellNotice, type AppLogger } from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { ArtifactCommentAnchor, ArtifactCommentThread } from '../../types.ts'
import type { ArtifactsClientBridge } from '../remote-store.ts'
import { createCommentActions } from './comment-actions.ts'

/**
 * 一份产物的批注：列表随宿主事件刷新，增删改与发给 AI 走 {@link createCommentActions} 的统一规则。
 * `format` 把要发的批注写成发给 AI 的消息（两种产物的上下文不同）；`fallbackSessionId` 是产物所属对话。
 */
export function useArtifactComments(options: {
  readonly bridge: ArtifactsClientBridge
  readonly logger: AppLogger
  readonly messages: MessageScope
  readonly artifactId: string
  readonly fallbackSessionId: string | null | undefined
  readonly format: (threads: readonly ArtifactCommentThread[]) => string
}) {
  const { bridge, logger, messages, artifactId } = options
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const chat = useChat()

  const [comments, setComments] = useState<readonly ArtifactCommentThread[]>([])
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null)
  const [pendingAnchor, setPendingAnchor] = useState<ArtifactCommentAnchor | null>(null)
  const [dispatching, setDispatching] = useState(false)
  // 同步记一份：连点「发送」时第二次点击读到的状态可能还没重渲染
  const dispatchingRef = useRef(false)

  // 回调里读最新值，动作对象只随产物重建
  const latest = useRef({ comments, chat, t, showNotice, options })
  latest.current = { comments, chat, t, showNotice, options }

  // 重连补读可能和实时批注变更重叠，旧请求不能把已经解决的批注变回未解决。
  const sequenceRef = useRef(0)
  const reload = useCallback(async () => {
    if (!bridge.isConnected()) return
    const sequence = ++sequenceRef.current
    try {
      const next = await bridge.listComments(artifactId, 'all')
      if (sequence === sequenceRef.current) setComments(next)
    } catch (error) {
      logger.debug('load artifact comments failed', { artifactId, error })
    }
  }, [artifactId, bridge, logger])

  useEffect(() => {
    setComments([])
    setActiveCommentId(null)
    setPendingAnchor(null)
    void reload()
    const offConnection = bridge.subscribeConnection(() => {
      if (bridge.isConnected()) void reload()
      else sequenceRef.current++
    })
    const offEvents = bridge.subscribeEvents((event) => {
      if (event.kind === 'artifact/comments-changed' && event.artifactId === artifactId) void reload()
    })
    return () => {
      sequenceRef.current++
      offConnection()
      offEvents()
    }
  }, [artifactId, bridge, reload])

  const actions = useMemo(
    () =>
      createCommentActions({
        bridge,
        artifactId,
        targetSessionId: () =>
          latest.current.chat.sessionId ?? latest.current.options.fallbackSessionId ?? null,
        sendMessage: (sessionId, text) => latest.current.chat.sendMessage(sessionId, text),
        format: (threads) => latest.current.options.format(threads),
        notify: (type, key, params) => latest.current.showNotice(type, latest.current.t(key, params)),
        warn: (message, details) => logger.warn(message, details),
        reload,
        setDispatching: (value) => {
          dispatchingRef.current = value
          setDispatching(value)
        },
        isDispatching: () => dispatchingRef.current,
        drafts: () => latest.current.comments.filter((item) => item.status === 'draft'),
        onCreated: (thread) => {
          setPendingAnchor(null)
          setActiveCommentId(thread.id)
        },
        onDeleted: (commentId) => setActiveCommentId((current) => (current === commentId ? null : current)),
      }),
    [artifactId, bridge, logger, reload],
  )

  const draftCount = useMemo(() => comments.filter((item) => item.status === 'draft').length, [comments])
  const unresolvedCount = useMemo(() => comments.filter((item) => item.status !== 'resolved').length, [comments])

  return {
    comments,
    draftCount,
    unresolvedCount,
    activeCommentId,
    setActiveCommentId,
    pendingAnchor,
    setPendingAnchor,
    dispatching,
    sendAllDrafts: actions.sendAllDrafts,
    /** 直接展开给 CommentsPanel。 */
    panelHandlers: {
      onCreateComment: actions.create,
      onSendAllDrafts: actions.sendAllDrafts,
      onSendSingleDraft: actions.sendDraft,
      onUpdateDraft: actions.updateDraft,
      onReplyComment: actions.reply,
      onSetStatus: actions.setStatus,
      onDeleteComment: actions.remove,
    },
  }
}

/** 按锚点所在的章节或幻灯片统计未解决批注数，侧栏角标用。`keyOf` 返回 null 的批注不计。 */
export function countUnresolvedBy(
  comments: readonly ArtifactCommentThread[],
  keyOf: (anchor: ArtifactCommentAnchor) => string | null,
): Map<string, { total: number; hasDraft: boolean }> {
  const counts = new Map<string, { total: number; hasDraft: boolean }>()
  for (const item of comments) {
    if (item.status === 'resolved') continue
    const key = keyOf(item.anchor)
    if (key === null) continue
    const prev = counts.get(key) ?? { total: 0, hasDraft: false }
    counts.set(key, { total: prev.total + 1, hasDraft: prev.hasDraft || item.status === 'draft' })
  }
  return counts
}
