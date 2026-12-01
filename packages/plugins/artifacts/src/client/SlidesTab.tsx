import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  Input,
  ScrollArea,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useChat,
  useMessages,
  useShellNotice,
  useSidePanel,
  type AppLogger,
} from '@ftai/plugin-sdk/app'
import type { FeatureTab, MessageScope } from '@ftai/plugin-sdk/features'
import {
  IconChevronLeft,
  IconChevronRight,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconLoader2,
  IconMaximize,
  IconMessageCircle,
  IconMessagePlus,
  IconMinimize,
  IconNotes,
  IconPresentation,
  IconSend,
  IconX,
  IconZoomIn,
  IconZoomOut,
} from '@tabler/icons-react'
import type {
  ArtifactCommentAnchor,
  ArtifactCommentThread,
  SlideAspect,
  SlideRuntimeDiagnostic,
  SlidesSnapshot,
} from '../types.ts'
import { formatCommentsForChatDispatch } from './comment-dispatch.ts'
import { CommentsPanel } from './CommentsPanel.tsx'
import type { ArtifactsClientBridge } from './remote-store.ts'
import { SlidesExportMenu } from './SlidesExportMenu.tsx'

export interface ArtifactTabData {
  readonly artifactId: string
  readonly type: string
  readonly title?: string
}

interface StageSize {
  readonly width: number
  readonly height: number
}

const MIN_ZOOM = 0.5
const MAX_ZOOM = 3
const ZOOM_STEP = 0.25

function clampZoom(value: number): number {
  return Math.round(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value)) * 100) / 100
}

function artifactStageOrigin(artifactId: string): string {
  return `ftai-artifact://${artifactId}`
}

function buildStageUrl(params: {
  artifactId: string
  mode: 'stage' | 'thumb'
  slideId: string
  aspect: SlideAspect
  version: number
}): string {
  const hostOrigin = typeof window !== 'undefined' ? window.location.origin : ''
  const query = new URLSearchParams({
    mode: params.mode,
    slide: params.slideId,
    aspect: params.aspect,
    v: String(params.version),
    ...(params.mode === 'stage' && hostOrigin ? { hostOrigin } : {}),
  })
  return `${artifactStageOrigin(params.artifactId)}/_stage/stage.html?${query.toString()}`
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.isContentEditable
}

export function createSlidesTabComponent(deps: {
  readonly bridge: ArtifactsClientBridge
  readonly messages: MessageScope
  readonly logger: AppLogger
  readonly invalidate: () => void
}) {
  const { bridge, messages: scope, logger, invalidate } = deps

  return function SlidesTab({ tab }: { tab: FeatureTab<ArtifactTabData> }) {
    const { t } = useMessages(scope)
    const { showNotice } = useShellNotice()
    const panels = useSidePanel()
    const chat = useChat()
    const artifactId = tab.data.artifactId

    const [snapshot, setSnapshot] = useState<SlidesSnapshot | null>(null)
    const [loading, setLoading] = useState(true)
    const [errorKind, setErrorKind] = useState<'not-found' | 'failed' | null>(null)
    const [activeSlideId, setActiveSlideId] = useState<string>('')
    const [sidebarOpen, setSidebarOpen] = useState(true)
    const [notesOpen, setNotesOpen] = useState(false)
    const [isFullscreen, setIsFullscreen] = useState(false)
    const [editingTitle, setEditingTitle] = useState(false)
    const [titleDraft, setTitleDraft] = useState('')
    const [stageSize, setStageSize] = useState<StageSize>({ width: 640, height: 360 })
    const [zoom, setZoom] = useState(1)

    // Phase 2：通用批注与演讲者备注编辑状态
    const [comments, setComments] = useState<readonly ArtifactCommentThread[]>([])
    const [commentMode, setCommentMode] = useState(false)
    const [commentsOpen, setCommentsOpen] = useState(false)
    const [activeCommentId, setActiveCommentId] = useState<string | null>(null)
    const [pendingAnchor, setPendingAnchor] = useState<ArtifactCommentAnchor | null>(null)
    const [dispatchingComments, setDispatchingComments] = useState(false)

    const [notesDraft, setNotesDraft] = useState('')
    const [notesFocused, setNotesFocused] = useState(false)
    const [notesState, setNotesState] = useState<'idle' | 'saving' | 'saved'>('idle')

    const rootRef = useRef<HTMLDivElement | null>(null)
    const stageWrapRef = useRef<HTMLDivElement | null>(null)
    const stageIframeRef = useRef<HTMLIFrameElement | null>(null)
    const stageReadyRef = useRef(false)
    const prevReadySlideCountRef = useRef(0)
    const pendingHighlightRef = useRef<string | null>(null)
    const notesSavedTimerRef = useRef<number | null>(null)

    const aspect: SlideAspect = snapshot?.deck?.aspect ?? '16:9'
    const canvasW = aspect === '4:3' ? 1440 : 1920
    const canvasH = 1080
    const slides = snapshot?.slides ?? []
    const title = snapshot?.meta.title ?? tab.data.title ?? t('tabTitle')
    const version = snapshot?.meta.version ?? 1
    const isZh = t('tabTitle') === '幻灯片'

    const activeIndex = useMemo(() => {
      if (!slides.length) return -1
      const idx = slides.findIndex((item) => item.id === activeSlideId)
      return idx >= 0 ? idx : 0
    }, [slides, activeSlideId])

    const activeSlide = activeIndex >= 0 ? slides[activeIndex] : undefined

    const draftCount = useMemo(
      () => comments.filter((item) => item.status === 'draft').length,
      [comments],
    )
    const unresolvedCount = useMemo(
      () => comments.filter((item) => item.status !== 'resolved').length,
      [comments],
    )
    const unresolvedBySlide = useMemo(() => {
      const counts = new Map<string, { total: number; hasDraft: boolean }>()
      for (const item of comments) {
        if (item.status === 'resolved') continue
        if (item.anchor.kind === 'text-quote' || item.anchor.kind === 'section') continue
        const prev = counts.get(item.anchor.slideId) ?? { total: 0, hasDraft: false }
        counts.set(item.anchor.slideId, {
          total: prev.total + 1,
          hasDraft: prev.hasDraft || item.status === 'draft',
        })
      }
      return counts
    }, [comments])

    const loadSnapshot = useCallback(async () => {
      if (!bridge.isConnected()) return
      try {
        const snap = await bridge.readSlidesSnapshot(artifactId)
        setSnapshot(snap)
        setErrorKind(null)
        setLoading(false)
        invalidate()
        panels.updateFeatureTab<ArtifactTabData>('artifacts', tab.id, (prev) =>
          prev.title === snap.meta.title ? prev : { ...prev, title: snap.meta.title },
        )

        const readySlides = snap.slides.filter((item) => item.exists)
        // 流式写入期间保持当前停留页码不跳转；仅首次从空骨架产出页面或当前页被删除时切到首张可用页。
        setActiveSlideId((prev) => {
          const prevStillExists = prev && snap.slides.some((item) => item.id === prev)
          if (prevReadySlideCountRef.current === 0 && readySlides.length > 0 && !prevStillExists) {
            return readySlides[0]!.id
          }
          if (prevStillExists) return prev
          return readySlides[0]?.id ?? snap.slides[0]?.id ?? ''
        })
        prevReadySlideCountRef.current = readySlides.length
      } catch (error) {
        const code = (error as { code?: string })?.code
        setErrorKind(code === 'ftai-artifacts/not-found' ? 'not-found' : 'failed')
        setLoading(false)
        logger.warn('load slides snapshot failed', { artifactId, error })
      }
    }, [artifactId, panels, tab.id])

    const loadComments = useCallback(async () => {
      if (!bridge.isConnected()) return
      try {
        const list = await bridge.listComments(artifactId, 'all')
        setComments(list)
      } catch (error) {
        logger.debug('load artifact comments failed', { artifactId, error })
      }
    }, [artifactId])

    // 初始加载 & remote 连接就绪后自动拉取快照与批注
    useEffect(() => {
      setLoading(true)
      setErrorKind(null)
      prevReadySlideCountRef.current = 0
      setComments([])
      setPendingAnchor(null)
      setActiveCommentId(null)
      setCommentMode(false)
      void loadSnapshot()
      void loadComments()
      return bridge.subscribeConnection(() => {
        if (bridge.isConnected()) {
          void loadSnapshot()
          void loadComments()
        }
      })
    }, [loadSnapshot, loadComments])

    // 订阅流式局部热更新与批注变更事件
    useEffect(() => {
      return bridge.subscribeEvents((event) => {
        if (event.kind === 'artifact/deleted' && event.artifactId === artifactId) {
          setErrorKind('not-found')
          return
        }
        if (event.kind === 'artifact/comments-changed' && event.artifactId === artifactId) {
          void loadComments()
          return
        }
        if (
          (event.kind === 'artifact/updated' || event.kind === 'artifact/renamed' || event.kind === 'artifact/created')
          && event.artifact.id === artifactId
        ) {
          void loadSnapshot()
        }
      })
    }, [artifactId, loadSnapshot, loadComments])

    // 同步当前页演讲者备注到编辑框（用户未聚焦编辑时同步最新值）
    useEffect(() => {
      if (!notesFocused) {
        setNotesDraft(activeSlide?.notes ?? '')
      }
    }, [activeSlide?.id, activeSlide?.notes, notesFocused])

    useEffect(() => {
      return () => {
        if (notesSavedTimerRef.current !== null) {
          window.clearTimeout(notesSavedTimerRef.current)
        }
      }
    }, [])

    // 根据舞台可用区域实时计算等比缩放后的画布盒尺寸
    useEffect(() => {
      const container = stageWrapRef.current
      if (!container) return
      const updateSize = () => {
        if (container.clientWidth === 0 || container.clientHeight === 0) return
        const pad = isFullscreen ? 0 : 24
        const availW = Math.max(120, container.clientWidth - pad * 2)
        const availH = Math.max(80, container.clientHeight - pad * 2)
        const scale = Math.min(availW / canvasW, availH / canvasH)
        setStageSize({
          width: Math.max(120, Math.floor(canvasW * scale)),
          height: Math.max(80, Math.floor(canvasH * scale)),
        })
      }
      updateSize()
      const observer = new ResizeObserver(updateSize)
      observer.observe(container)
      return () => observer.disconnect()
    }, [canvasW, canvasH, isFullscreen, sidebarOpen, notesOpen, commentsOpen, loading, errorKind])

    // 全屏状态同步
    useEffect(() => {
      const onFsChange = () => {
        const fs = document.fullscreenElement === rootRef.current
        setIsFullscreen(fs)
        if (fs) {
          setCommentMode(false)
        }
      }
      document.addEventListener('fullscreenchange', onFsChange)
      return () => document.removeEventListener('fullscreenchange', onFsChange)
    }, [])

    const toggleFullscreen = useCallback(() => {
      const el = rootRef.current
      if (!el) return
      if (document.fullscreenElement === el) {
        void document.exitFullscreen?.()
      } else {
        void el.requestFullscreen?.()
      }
    }, [])

    const postToStage = useCallback(
      (message: Record<string, unknown>) => {
        const win = stageIframeRef.current?.contentWindow
        if (!win || !stageReadyRef.current) return
        win.postMessage(message, artifactStageOrigin(artifactId))
      },
      [artifactId],
    )

    // 切换当前页或版本递增时，通知已就绪的舞台 iframe 原地热渲染（不刷新整帧）
    useEffect(() => {
      if (!activeSlide?.exists) return
      postToStage({
        type: 'render',
        slideId: activeSlide.id,
        version,
        aspect,
        revealAllFragments: false,
      })
    }, [activeSlide?.id, activeSlide?.exists, version, aspect, postToStage])

    // 同步演示态、批注模式与批注浮层数据给沙箱舞台
    useEffect(() => {
      postToStage({ type: 'set-presentation-mode', presenting: isFullscreen })
    }, [isFullscreen, postToStage])

    useEffect(() => {
      postToStage({ type: 'set-comment-mode', enabled: !isFullscreen && commentMode })
    }, [commentMode, isFullscreen, postToStage])

    useEffect(() => {
      postToStage({
        type: 'sync-comments',
        comments,
        activeCommentId,
        draftAnchor: pendingAnchor,
      })
    }, [comments, activeCommentId, pendingAnchor, postToStage])

    const jumpToIndex = useCallback(
      (nextIndex: number) => {
        if (!slides.length) return
        const clamped = Math.max(0, Math.min(slides.length - 1, nextIndex))
        const target = slides[clamped]
        if (target) setActiveSlideId(target.id)
      },
      [slides],
    )

    const stepNext = useCallback(() => {
      if (stageReadyRef.current && activeSlide?.exists) {
        postToStage({ type: 'step-fragment', direction: 'next' })
      } else {
        jumpToIndex(activeIndex + 1)
      }
    }, [activeIndex, activeSlide?.exists, jumpToIndex, postToStage])

    const stepPrev = useCallback(() => {
      if (stageReadyRef.current && activeSlide?.exists) {
        postToStage({ type: 'step-fragment', direction: 'prev' })
      } else {
        jumpToIndex(activeIndex - 1)
      }
    }, [activeIndex, activeSlide?.exists, jumpToIndex, postToStage])

    const zoomIn = useCallback(() => {
      setZoom((prev) => clampZoom(prev + ZOOM_STEP))
    }, [])

    const zoomOut = useCallback(() => {
      setZoom((prev) => clampZoom(prev - ZOOM_STEP))
    }, [])

    const resetZoom = useCallback(() => {
      setZoom(1)
    }, [])

    const applyWheelZoom = useCallback((deltaY: number) => {
      if (isFullscreen) return
      // 触控板双指捏合与 Ctrl/Cmd+滚轮按增量平滑缩放，限制单次跳变幅度避免手感过冲
      const factor = deltaY < 0 ? 0.1 : -0.1
      setZoom((prev) => clampZoom(prev + factor))
    }, [isFullscreen])

    // ── 批注派发与操作处理 ───────────────────────────────────────────────────

    const resolveTargetSessionId = useCallback((): string | null => {
      return chat.sessionId ?? snapshot?.meta.sessionId ?? null
    }, [chat.sessionId, snapshot?.meta.sessionId])

    const dispatchThreadsToChat = useCallback(
      (threads: readonly ArtifactCommentThread[]): boolean => {
        if (threads.length === 0) return false
        const targetSessionId = resolveTargetSessionId()
        if (!targetSessionId) {
          showNotice('error', t('comments.noSession'))
          return false
        }
        const message = formatCommentsForChatDispatch({
          artifactId,
          artifactTitle: title,
          slides,
          threads,
          isZh,
        })
        // 普通发送会等到模型整轮流结束才 resolve；提交落盘完成后异步投递，避免阻塞审阅界面继续操作。
        void chat.sendMessage(targetSessionId, message).catch((error) => {
          logger.warn('dispatch artifact comments to chat failed', { artifactId, error })
        })
        showNotice('success', t('comments.dispatched', { count: threads.length }))
        return true
      },
      [artifactId, chat, isZh, resolveTargetSessionId, showNotice, slides, t, title],
    )

    const handleCreateComment = useCallback(
      async (anchor: ArtifactCommentAnchor, body: string, sendNow: boolean) => {
        if (sendNow && !resolveTargetSessionId()) {
          showNotice('error', t('comments.noSession'))
          return
        }
        setDispatchingComments(sendNow)
        try {
          const created = await bridge.createComment(artifactId, {
            anchor,
            body,
            status: sendNow ? 'open' : 'draft',
          })
          setPendingAnchor(null)
          setActiveCommentId(created.id)
          await loadComments()
          if (sendNow) {
            dispatchThreadsToChat([created])
          }
        } catch (error) {
          logger.warn('create artifact comment failed', { artifactId, error })
          showNotice('error', t('comments.actionFailed'))
        } finally {
          setDispatchingComments(false)
        }
      },
      [artifactId, dispatchThreadsToChat, loadComments, resolveTargetSessionId, showNotice, t],
    )

    const handleSendAllDrafts = useCallback(async () => {
      if (draftCount === 0 || dispatchingComments) return
      if (!resolveTargetSessionId()) {
        showNotice('error', t('comments.noSession'))
        return
      }
      setDispatchingComments(true)
      try {
        const submitted = await bridge.submitComments(artifactId)
        await loadComments()
        if (submitted.length > 0) {
          dispatchThreadsToChat(submitted)
        }
      } catch (error) {
        logger.warn('submit draft comments failed', { artifactId, error })
        showNotice('error', t('comments.actionFailed'))
      } finally {
        setDispatchingComments(false)
      }
    }, [artifactId, dispatchThreadsToChat, dispatchingComments, draftCount, loadComments, resolveTargetSessionId, showNotice, t])

    const handleSendSingleDraft = useCallback(
      async (commentId: string) => {
        if (dispatchingComments) return
        if (!resolveTargetSessionId()) {
          showNotice('error', t('comments.noSession'))
          return
        }
        setDispatchingComments(true)
        try {
          const submitted = await bridge.submitComments(artifactId, [commentId])
          await loadComments()
          if (submitted.length > 0) {
            dispatchThreadsToChat(submitted)
          }
        } catch (error) {
          logger.warn('submit single draft comment failed', { artifactId, commentId, error })
          showNotice('error', t('comments.actionFailed'))
        } finally {
          setDispatchingComments(false)
        }
      },
      [artifactId, dispatchThreadsToChat, dispatchingComments, loadComments, resolveTargetSessionId, showNotice, t],
    )

    const handleUpdateDraft = useCallback(
      async (commentId: string, body: string) => {
        try {
          await bridge.updateCommentDraft(artifactId, commentId, body)
          await loadComments()
        } catch (error) {
          logger.warn('update comment draft failed', { artifactId, commentId, error })
          showNotice('error', t('comments.actionFailed'))
        }
      },
      [artifactId, loadComments, showNotice, t],
    )

    const handleReplyComment = useCallback(
      async (commentId: string, body: string, sendToAi: boolean) => {
        if (sendToAi && !resolveTargetSessionId()) {
          showNotice('error', t('comments.noSession'))
          return
        }
        setDispatchingComments(sendToAi)
        try {
          const updated = await bridge.replyComment(artifactId, commentId, body, sendToAi ? true : undefined)
          await loadComments()
          if (sendToAi) {
            dispatchThreadsToChat([updated])
          }
        } catch (error) {
          logger.warn('reply comment failed', { artifactId, commentId, error })
          showNotice('error', t('comments.actionFailed'))
        } finally {
          setDispatchingComments(false)
        }
      },
      [artifactId, dispatchThreadsToChat, loadComments, resolveTargetSessionId, showNotice, t],
    )

    const handleSetCommentStatus = useCallback(
      async (commentId: string, status: 'open' | 'resolved') => {
        try {
          await bridge.setCommentStatus(artifactId, commentId, status)
          await loadComments()
        } catch (error) {
          logger.warn('set comment status failed', { artifactId, commentId, status, error })
          showNotice('error', t('comments.actionFailed'))
        }
      },
      [artifactId, loadComments, showNotice, t],
    )

    const handleDeleteComment = useCallback(
      async (commentId: string) => {
        try {
          await bridge.deleteComment(artifactId, commentId)
          if (activeCommentId === commentId) setActiveCommentId(null)
          await loadComments()
        } catch (error) {
          logger.warn('delete comment failed', { artifactId, commentId, error })
          showNotice('error', t('comments.actionFailed'))
        }
      },
      [activeCommentId, artifactId, loadComments, showNotice, t],
    )

    const handleSelectComment = useCallback(
      (thread: ArtifactCommentThread) => {
        setActiveCommentId(thread.id)
        if (thread.anchor.kind === 'text-quote' || thread.anchor.kind === 'section') return
        if (thread.anchor.slideId !== activeSlide?.id) {
          pendingHighlightRef.current = thread.id
          setActiveSlideId(thread.anchor.slideId)
        } else {
          postToStage({ type: 'highlight-comment', commentId: thread.id })
        }
      },
      [activeSlide?.id, postToStage],
    )

    const openCommentsDrawer = useCallback(() => {
      setCommentsOpen(true)
      // 右栏较窄时自动折叠左侧缩略图轨，避免同时展开两翼把舞台挤压过小
      const rootW = rootRef.current?.clientWidth ?? 0
      if (rootW > 0 && rootW < 820) {
        setSidebarOpen(false)
      }
    }, [])

    const toggleCommentsDrawer = useCallback(() => {
      setCommentsOpen((prev) => {
        const next = !prev
        if (next) {
          const rootW = rootRef.current?.clientWidth ?? 0
          if (rootW > 0 && rootW < 820) {
            setSidebarOpen(false)
          }
        }
        return next
      })
    }, [])

    const toggleSidebar = useCallback(() => {
      setSidebarOpen((prev) => {
        const next = !prev
        if (next) {
          const rootW = rootRef.current?.clientWidth ?? 0
          if (rootW > 0 && rootW < 820) {
            setCommentsOpen(false)
          }
        }
        return next
      })
    }, [])

    const handleAddSlideComment = useCallback(() => {
      if (!activeSlide?.id) return
      openCommentsDrawer()
      setPendingAnchor({ kind: 'slide', slideId: activeSlide.id })
    }, [activeSlide?.id, openCommentsDrawer])

    // ── 静态文本双击回写 & 演讲者备注保存 ───────────────────────────────────

    const handleInlineTextCommit = useCallback(
      async (slideId: string, baseVersion: number, textPath: string, newText: string, expectedText: string) => {
        try {
          await bridge.patchSlideText(artifactId, baseVersion, slideId, textPath, newText, expectedText)
          showNotice('success', t('edit.textSaved'))
        } catch (error) {
          const code = (error as { code?: string })?.code
          logger.warn('patch slide static text failed', { artifactId, slideId, textPath, error })
          if (code === 'ftai-artifacts/conflict') {
            showNotice('error', t('edit.textConflict'))
            void loadSnapshot()
          } else {
            postToStage({ type: 'text-revert', textPath, originalText: expectedText })
            showNotice('error', t('edit.textFailed'))
          }
        }
      },
      [artifactId, loadSnapshot, postToStage, showNotice, t],
    )

    const commitSpeakerNotes = useCallback(async () => {
      if (!activeSlide?.exists) return
      const currentSaved = (activeSlide.notes ?? '').trim()
      const nextTrimmed = notesDraft.trim()
      if (nextTrimmed === currentSaved) return
      setNotesState('saving')
      try {
        await bridge.patchSlideNotes(artifactId, version, activeSlide.id, notesDraft)
        setNotesState('saved')
        if (notesSavedTimerRef.current !== null) {
          window.clearTimeout(notesSavedTimerRef.current)
        }
        notesSavedTimerRef.current = window.setTimeout(() => {
          setNotesState('idle')
          notesSavedTimerRef.current = null
        }, 1600)
      } catch (error) {
        setNotesState('idle')
        const code = (error as { code?: string })?.code
        logger.warn('patch speaker notes failed', { artifactId, slideId: activeSlide.id, error })
        showNotice('error', code === 'ftai-artifacts/conflict' ? t('edit.textConflict') : t('notes.saveFailed'))
        if (code === 'ftai-artifacts/conflict') void loadSnapshot()
      }
    }, [activeSlide?.exists, activeSlide?.id, activeSlide?.notes, artifactId, loadSnapshot, notesDraft, showNotice, t, version])

    // 监听来自沙箱舞台 iframe 的 postMessage（严格校验 origin）
    useEffect(() => {
      const expectedOrigin = artifactStageOrigin(artifactId)
      const onMessage = (event: MessageEvent) => {
        if (event.origin !== expectedOrigin) return
        if (event.source !== stageIframeRef.current?.contentWindow) return
        const data = event.data as Record<string, unknown> | null
        if (!data || data.source !== 'ftai-slides-stage' || data.mode !== 'stage') return

        if (data.type === 'ready') {
          stageReadyRef.current = true
          postToStage({ type: 'set-presentation-mode', presenting: isFullscreen })
          postToStage({ type: 'set-comment-mode', enabled: !isFullscreen && commentMode })
          postToStage({ type: 'sync-comments', comments, activeCommentId, draftAnchor: pendingAnchor })
          if (activeSlide?.exists) {
            postToStage({
              type: 'render',
              slideId: activeSlide.id,
              version,
              aspect,
              revealAllFragments: false,
            })
          }
          return
        }

        if (data.type === 'rendered') {
          if (pendingHighlightRef.current) {
            const targetId = pendingHighlightRef.current
            pendingHighlightRef.current = null
            postToStage({ type: 'highlight-comment', commentId: targetId })
          }
          return
        }

        if (data.type === 'comment-anchor-picked' && data.anchor && typeof data.anchor === 'object') {
          setPendingAnchor(data.anchor as ArtifactCommentAnchor)
          openCommentsDrawer()
          return
        }

        if (data.type === 'comment-pin-click' && typeof data.commentId === 'string') {
          setActiveCommentId(data.commentId)
          openCommentsDrawer()
          postToStage({ type: 'highlight-comment', commentId: data.commentId })
          return
        }

        if (
          data.type === 'text-commit'
          && typeof data.slideId === 'string'
          && typeof data.textPath === 'string'
          && typeof data.newText === 'string'
          && typeof data.expectedText === 'string'
        ) {
          const baseVer = typeof data.version === 'number' ? data.version : version
          void handleInlineTextCommit(data.slideId, baseVer, data.textPath, data.newText, data.expectedText)
          return
        }

        if (data.type === 'step-result' && data.handled === false) {
          if (data.direction === 'next' && activeIndex < slides.length - 1) {
            jumpToIndex(activeIndex + 1)
          } else if (data.direction === 'prev' && activeIndex > 0) {
            jumpToIndex(activeIndex - 1)
          }
          return
        }

        if (data.type === 'keydown' && typeof data.key === 'string') {
          const k = data.key
          if (k === 'ArrowRight' || k === 'ArrowDown' || k === ' ' || k === 'PageDown') {
            stepNext()
          } else if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'PageUp') {
            stepPrev()
          } else if (k === 'f' || k === 'F') {
            toggleFullscreen()
          } else if (k === 'c' || k === 'C') {
            if (!isFullscreen) {
              setCommentMode((prev) => !prev)
            }
          } else if (k === 'Escape') {
            if (isFullscreen) {
              void document.exitFullscreen?.()
            } else if (pendingAnchor) {
              setPendingAnchor(null)
            } else if (commentMode) {
              setCommentMode(false)
            }
          } else if (!isFullscreen && (k === '+' || k === '=')) {
            zoomIn()
          } else if (!isFullscreen && k === '-') {
            zoomOut()
          } else if (!isFullscreen && k === '0') {
            resetZoom()
          }
          return
        }

        if (data.type === 'wheel-zoom' && typeof data.deltaY === 'number') {
          applyWheelZoom(data.deltaY)
          return
        }

        if (data.type === 'diagnostic' && data.diagnostic && typeof data.diagnostic === 'object') {
          const diag = data.diagnostic as SlideRuntimeDiagnostic
          // 客观记录溢出/脚本异常/资源加载失败信号，作为未来是否收敛 DSL 的量化依据
          logger.warn('[SlidesTelemetry]', diag)
        }
      }
      window.addEventListener('message', onMessage)
      return () => window.removeEventListener('message', onMessage)
    }, [
      artifactId,
      activeCommentId,
      activeIndex,
      activeSlide?.id,
      activeSlide?.exists,
      aspect,
      commentMode,
      comments,
      handleInlineTextCommit,
      isFullscreen,
      jumpToIndex,
      openCommentsDrawer,
      pendingAnchor,
      postToStage,
      slides.length,
      stepNext,
      stepPrev,
      toggleFullscreen,
      version,
      zoomIn,
      zoomOut,
      resetZoom,
      applyWheelZoom,
    ])

    // 外层容器捕获 Ctrl/Cmd + 滚轮与触控板捏合手势
    useEffect(() => {
      const container = stageWrapRef.current
      if (!container) return
      const onWheel = (event: WheelEvent) => {
        if (event.ctrlKey || event.metaKey) {
          event.preventDefault()
          applyWheelZoom(event.deltaY)
        }
      }
      container.addEventListener('wheel', onWheel, { passive: false })
      return () => container.removeEventListener('wheel', onWheel)
    }, [applyWheelZoom, loading, errorKind])

    // 容器级键盘快捷键（处于任意输入框/文本框编辑态时不拦截）
    const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (editingTitle || isEditableTarget(event.target)) return
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === ' ') {
        event.preventDefault()
        stepNext()
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault()
        stepPrev()
      } else if (event.key === 'f' || event.key === 'F') {
        event.preventDefault()
        toggleFullscreen()
      } else if (!isFullscreen && (event.key === 'c' || event.key === 'C')) {
        event.preventDefault()
        setCommentMode((prev) => !prev)
      } else if (event.key === 'Escape') {
        if (pendingAnchor) {
          event.preventDefault()
          setPendingAnchor(null)
        } else if (commentMode) {
          event.preventDefault()
          setCommentMode(false)
        }
      } else if (!isFullscreen && (event.key === '+' || event.key === '=')) {
        event.preventDefault()
        zoomIn()
      } else if (!isFullscreen && event.key === '-') {
        event.preventDefault()
        zoomOut()
      } else if (!isFullscreen && event.key === '0') {
        event.preventDefault()
        resetZoom()
      }
    }

    const startRename = () => {
      setTitleDraft(title)
      setEditingTitle(true)
    }

    const commitRename = async () => {
      setEditingTitle(false)
      const next = titleDraft.trim()
      if (!next || next === title) return
      try {
        await bridge.renameArtifact(artifactId, next)
      } catch (error) {
        logger.warn('rename artifact failed', { artifactId, error })
        showNotice('error', t('stage.renameFailed'))
      }
    }

    const stageInitialUrl = useMemo(() => {
      const initialSlide = activeSlide?.exists ? activeSlide.id : ''
      stageReadyRef.current = false
      return buildStageUrl({
        artifactId,
        mode: 'stage',
        slideId: initialSlide,
        aspect,
        version: 1,
      })
      // 仅在切换 artifactId 时重建 iframe，换页与版本刷新走 postMessage 零闪屏热更新
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [artifactId])

    const effectiveZoom = isFullscreen ? 1 : zoom
    const renderedStageWidth = Math.max(120, Math.round(stageSize.width * effectiveZoom))
    const renderedStageHeight = Math.max(80, Math.round(stageSize.height * effectiveZoom))

    if (loading) {
      return (
        <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
          <IconLoader2 className="size-4 animate-spin" aria-hidden="true" />
          <span>{t('stage.loading')}</span>
        </div>
      )
    }

    if (errorKind) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
          <IconPresentation className="size-8 text-muted-foreground" aria-hidden="true" />
          <p className="text-sm text-muted-foreground">
            {errorKind === 'not-found' ? t('stage.notFound') : t('stage.loadFailed')}
          </p>
          {errorKind === 'failed' && (
            <Button variant="outline" size="xs" onClick={() => void loadSnapshot()}>
              {t('stage.retry')}
            </Button>
          )}
        </div>
      )
    }

    return (
      <div
        ref={rootRef}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        className="flex h-full min-h-0 flex-col bg-background text-foreground outline-none"
      >
        {/* 顶栏 */}
        {!isFullscreen && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={toggleSidebar}
                    aria-label={t('toolbar.toggleSidebar')}
                  >
                    {sidebarOpen ? (
                      <IconLayoutSidebarLeftCollapse className="size-4" aria-hidden="true" />
                    ) : (
                      <IconLayoutSidebarLeftExpand className="size-4" aria-hidden="true" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('toolbar.toggleSidebar')}</TooltipContent>
              </Tooltip>

              {editingTitle ? (
                <Input
                  value={titleDraft}
                  autoFocus
                  placeholder={t('toolbar.renamePlaceholder')}
                  className="h-7 w-48 text-sm"
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={() => void commitRename()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void commitRename()
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      setEditingTitle(false)
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  title={t('toolbar.renameHint')}
                  onDoubleClick={startRename}
                  className="truncate rounded px-1.5 py-0.5 text-left text-sm font-medium text-foreground hover:bg-muted"
                >
                  {title}
                </button>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <div className="mr-1 flex items-center gap-0.5">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      disabled={activeIndex <= 0}
                      onClick={stepPrev}
                      aria-label={t('toolbar.prevSlide')}
                    >
                      <IconChevronLeft className="size-4" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{t('toolbar.prevSlide')}</TooltipContent>
                </Tooltip>
                <span className="min-w-12 text-center text-xs tabular-nums text-muted-foreground">
                  {slides.length > 0 ? `${String(activeIndex + 1)} / ${String(slides.length)}` : '0 / 0'}
                </span>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      disabled={activeIndex < 0 || activeIndex >= slides.length - 1}
                      onClick={stepNext}
                      aria-label={t('toolbar.nextSlide')}
                    >
                      <IconChevronRight className="size-4" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{t('toolbar.nextSlide')}</TooltipContent>
                </Tooltip>
              </div>

              {/* 存在待发草稿且批注抽屉未展开时，顶栏提供一键发送主按钮 */}
              {draftCount > 0 && !commentsOpen && (
                <Button
                  variant="default"
                  size="xs"
                  disabled={dispatchingComments}
                  onClick={() => void handleSendAllDrafts()}
                  className="mr-0.5 gap-1"
                >
                  <IconSend className="size-3.5" aria-hidden="true" />
                  <span>{t('toolbar.sendDraftsShort', { count: draftCount })}</span>
                </Button>
              )}

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant={commentMode ? 'secondary' : 'ghost'}
                    size="icon-xs"
                    disabled={!activeSlide?.exists}
                    onClick={() => setCommentMode((prev) => !prev)}
                    aria-label={t('toolbar.annotateMode')}
                    aria-pressed={commentMode}
                  >
                    <IconMessagePlus className="size-4" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('toolbar.annotateMode')}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant={commentsOpen ? 'secondary' : 'ghost'}
                    size={unresolvedCount > 0 ? 'xs' : 'icon-xs'}
                    onClick={toggleCommentsDrawer}
                    aria-label={t('toolbar.commentsDrawer')}
                    aria-pressed={commentsOpen}
                    className={unresolvedCount > 0 ? 'gap-1 px-1.5' : undefined}
                  >
                    <IconMessageCircle className="size-4" aria-hidden="true" />
                    {unresolvedCount > 0 && (
                      <span className="text-2xs font-medium tabular-nums">{String(unresolvedCount)}</span>
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('toolbar.commentsDrawer')}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant={notesOpen ? 'secondary' : 'ghost'}
                    size="icon-xs"
                    onClick={() => setNotesOpen((open) => !open)}
                    aria-label={t('toolbar.speakerNotes')}
                    aria-pressed={notesOpen}
                  >
                    <IconNotes className="size-4" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('toolbar.speakerNotes')}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    disabled={slides.length === 0}
                    onClick={toggleFullscreen}
                    aria-label={t('toolbar.fullscreen')}
                  >
                    <IconMaximize className="size-4" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('toolbar.fullscreen')}</TooltipContent>
              </Tooltip>

              <SlidesExportMenu
                artifactId={artifactId}
                title={title}
                aspect={aspect}
                disabled={slides.filter((item) => item.exists).length === 0}
                bridge={bridge}
                messages={scope}
                logger={logger}
              />
            </div>
          </div>
        )}

        {/* 中部：左侧缩略图轨 + 自适应舞台 + 可选右侧批注抽屉 */}
        <div className="flex min-h-0 flex-1">
          {!isFullscreen && sidebarOpen && (
            <div className="flex w-44 shrink-0 flex-col border-r border-border bg-muted/30">
              <ScrollArea className="min-h-0 flex-1">
                <div className="flex flex-col gap-2 p-2">
                  {slides.map((slide, idx) => {
                    const selected = idx === activeIndex
                    const badge = unresolvedBySlide.get(slide.id)
                    return (
                      <div key={slide.id} className="flex flex-col gap-1">
                        {slide.sectionTitle && (
                          <div className="truncate px-1 pt-1 text-xs font-medium text-muted-foreground">
                            {slide.sectionTitle}
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => setActiveSlideId(slide.id)}
                          className={`group relative overflow-hidden rounded-md border text-left transition-colors ${
                            selected ? 'border-primary bg-card' : 'border-border/70 bg-card hover:border-border'
                          }`}
                        >
                          <div
                            className="relative w-full overflow-hidden bg-muted/40"
                            style={{ aspectRatio: aspect === '4:3' ? '4 / 3' : '16 / 9' }}
                          >
                            {slide.exists ? (
                              <iframe
                                title={slide.id}
                                src={buildStageUrl({
                                  artifactId,
                                  mode: 'thumb',
                                  slideId: slide.id,
                                  aspect,
                                  version,
                                })}
                                sandbox="allow-scripts allow-same-origin"
                                loading="lazy"
                                tabIndex={-1}
                                className="pointer-events-none h-full w-full border-0"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center text-xs text-muted-foreground">
                                <IconLoader2 className="size-3.5 animate-spin" aria-hidden="true" />
                              </div>
                            )}
                            <span className="absolute bottom-1 left-1 rounded bg-background/85 px-1.5 py-0.5 text-xs tabular-nums text-foreground">
                              {idx + 1}
                            </span>
                            {badge && badge.total > 0 && (
                              <span
                                className={`absolute top-1 right-1 inline-flex min-w-5 items-center justify-center rounded-full px-1 py-0.5 text-3xs font-semibold tabular-nums shadow-xs ${
                                  badge.hasDraft
                                    ? 'bg-warning text-background'
                                    : 'bg-primary text-primary-foreground'
                                }`}
                              >
                                {String(badge.total)}
                              </span>
                            )}
                          </div>
                        </button>
                      </div>
                    )
                  })}
                </div>
              </ScrollArea>
            </div>
          )}

          {/* 中间舞台区域 */}
          <div className="relative flex min-h-0 flex-1 overflow-hidden">
            {/* 批注模式顶部轻量提示条 */}
            {!isFullscreen && commentMode && activeSlide?.exists && (
              <div className="absolute top-3 left-1/2 z-10 flex max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-2 rounded-full border border-primary/40 bg-background/95 px-3 py-1 text-xs text-foreground shadow-sm backdrop-blur">
                <IconMessagePlus className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span className="truncate">{t('comments.modeBanner')}</span>
                <button
                  type="button"
                  onClick={() => setCommentMode(false)}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <IconX className="size-3" aria-hidden="true" />
                  <span>{t('comments.exitMode')}</span>
                </button>
              </div>
            )}

            <div
              ref={stageWrapRef}
              className={`min-h-0 flex-1 ${
                isFullscreen ? 'flex items-center justify-center overflow-hidden bg-foreground' : 'overflow-auto bg-muted/40'
              }`}
            >
              {slides.length === 0 ? (
                <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
                  <IconLoader2 className="size-5 animate-spin" aria-hidden="true" />
                  <span>{t('stage.building')}</span>
                </div>
              ) : !activeSlide?.exists ? (
                <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
                  <IconLoader2 className="size-5 animate-spin" aria-hidden="true" />
                  <span>{t('stage.slidePending')}</span>
                </div>
              ) : (
                <div className={`flex min-h-full min-w-full ${isFullscreen ? '' : 'p-6'}`}>
                  <div
                    style={{ width: renderedStageWidth, height: renderedStageHeight }}
                    className={`relative m-auto shrink-0 overflow-hidden shadow-md ${isFullscreen ? '' : 'rounded-md border border-border/70'}`}
                  >
                    <iframe
                      ref={stageIframeRef}
                      title={title}
                      src={stageInitialUrl}
                      sandbox="allow-scripts allow-same-origin"
                      className="block h-full w-full border-0"
                    />
                  </div>
                </div>
              )}
            </div>

            {/* 侧边栏态悬浮缩放条 */}
            {!isFullscreen && activeSlide?.exists && (
              <div className="absolute right-3 bottom-3 z-10 flex items-center gap-0.5 rounded-full border border-border/70 bg-background/90 px-1.5 py-1 shadow-sm backdrop-blur">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-2xs"
                      disabled={zoom <= MIN_ZOOM}
                      onClick={zoomOut}
                      aria-label={t('toolbar.zoomOut')}
                    >
                      <IconZoomOut className="size-3.5" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{t('toolbar.zoomOut')}</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={resetZoom}
                      aria-label={t('toolbar.zoomReset')}
                      className="min-w-11 rounded px-1.5 py-0.5 text-center text-xs tabular-nums text-foreground hover:bg-muted"
                    >
                      {`${String(Math.round(zoom * 100))}%`}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{t('toolbar.zoomReset')}</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-2xs"
                      disabled={zoom >= MAX_ZOOM}
                      onClick={zoomIn}
                      aria-label={t('toolbar.zoomIn')}
                    >
                      <IconZoomIn className="size-3.5" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{t('toolbar.zoomIn')}</TooltipContent>
                </Tooltip>
              </div>
            )}

            {/* 全屏演示悬浮控制条 */}
            {isFullscreen && (
              <div className="absolute right-4 bottom-4 flex items-center gap-1 rounded-full border border-border/60 bg-background/90 px-2.5 py-1 shadow-md backdrop-blur">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  disabled={activeIndex <= 0}
                  onClick={stepPrev}
                  aria-label={t('toolbar.prevSlide')}
                >
                  <IconChevronLeft className="size-4" aria-hidden="true" />
                </Button>
                <span className="min-w-12 text-center text-xs tabular-nums text-foreground">
                  {slides.length > 0 ? `${String(activeIndex + 1)} / ${String(slides.length)}` : '0 / 0'}
                </span>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  disabled={activeIndex < 0 || activeIndex >= slides.length - 1}
                  onClick={stepNext}
                  aria-label={t('toolbar.nextSlide')}
                >
                  <IconChevronRight className="size-4" aria-hidden="true" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={toggleFullscreen}
                  aria-label={t('toolbar.exitFullscreen')}
                >
                  <IconMinimize className="size-4" aria-hidden="true" />
                </Button>
              </div>
            )}
          </div>

          {/* 右侧批注抽屉（全屏演示时自动隐藏） */}
          {!isFullscreen && commentsOpen && (
            <CommentsPanel
              messages={scope}
              slides={slides}
              activeSlideId={activeSlide?.id ?? ''}
              comments={comments}
              activeCommentId={activeCommentId}
              pendingAnchor={pendingAnchor}
              dispatching={dispatchingComments}
              onClose={() => setCommentsOpen(false)}
              onAddSlideComment={handleAddSlideComment}
              onCancelPending={() => setPendingAnchor(null)}
              onCreateComment={handleCreateComment}
              onSendAllDrafts={handleSendAllDrafts}
              onSendSingleDraft={handleSendSingleDraft}
              onUpdateDraft={handleUpdateDraft}
              onReplyComment={handleReplyComment}
              onSetStatus={handleSetCommentStatus}
              onDeleteComment={handleDeleteComment}
              onSelectComment={handleSelectComment}
            />
          )}
        </div>

        {/* 底部演讲者备注栏（支持就地编辑并经 OCC 写回 `<aside>`） */}
        {!isFullscreen && notesOpen && (
          <div className="flex shrink-0 flex-col border-t border-border bg-card">
            <div className="flex items-center justify-between border-b border-border/60 px-3 py-1.5">
              <span className="text-xs font-medium text-muted-foreground">{t('notes.title')}</span>
              {notesState !== 'idle' && (
                <span className={`text-2xs ${notesState === 'saved' ? 'text-success' : 'text-muted-foreground'}`}>
                  {notesState === 'saving' ? t('notes.saving') : t('notes.saved')}
                </span>
              )}
            </div>
            <div className="px-3 py-2">
              <Textarea
                rows={3}
                disabled={!activeSlide?.exists}
                value={notesDraft}
                placeholder={t('notes.placeholder')}
                onFocus={() => setNotesFocused(true)}
                onChange={(e) => setNotesDraft(e.target.value)}
                onBlur={() => {
                  setNotesFocused(false)
                  void commitSpeakerNotes()
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault()
                    void commitSpeakerNotes()
                  }
                }}
                className="min-h-16 max-h-32 resize-y border-transparent bg-transparent px-0 py-0 text-xs leading-relaxed shadow-none focus-visible:border-border focus-visible:bg-background focus-visible:px-2 focus-visible:py-1.5"
              />
            </div>
          </div>
        )}
      </div>
    )
  }
}
