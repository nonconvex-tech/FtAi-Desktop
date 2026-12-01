import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  ScrollArea,
  Textarea,
  useChat,
  useMessages,
  useShellNotice,
  type AppLogger,
} from '@ftai/plugin-sdk/app'
import type { FeatureTab, MessageScope } from '@ftai/plugin-sdk/features'
import {
  IconAlertTriangle,
  IconBook,
  IconCode,
  IconDeviceFloppy,
  IconFileText,
  IconLayoutSidebar,
  IconLoader2,
  IconMessageCircle,
  IconMinus,
  IconPlus,
  IconRefresh,
  IconSend,
} from '@tabler/icons-react'
import type {
  ArtifactCommentAnchor,
  ArtifactCommentThread,
  DocumentSnapshot,
  DocumentVisualSnapshot,
} from '../types.ts'
import { formatCommentsForChatDispatch } from './comment-dispatch.ts'
import { CommentsPanel } from './CommentsPanel.tsx'
import { DocumentExportMenu } from './DocumentExportMenu.tsx'
import type { ArtifactsClientBridge } from './remote-store.ts'
import type { ArtifactTabData } from './SlidesTab.tsx'

const DOC_CHANNEL = 'ftai-doc'
const MIN_ZOOM = 0.75
const MAX_ZOOM = 2.0
const ZOOM_STEP = 0.25
/** 面板宽度低于该阈值时自动收起左侧目录大纲，手动打开改为浮层覆盖，避免挤压正文阅读区。 */
const TOC_DOCK_MIN_WIDTH = 680
/** 面板宽度低于该阈值时左右两翼（目录大纲与批注抽屉）自动互斥折叠。 */
const DUAL_WING_MIN_WIDTH = 860
/** 与 doc-themes.css 的 `--doc-surface` / `--doc-canvas-bg` 保持一致，用作 iframe 底色。 */
const DOC_FLOW_SURFACE_BG = '#ffffff'
const DOC_PAPER_CANVAS_BG = '#f1f5f9'

interface DocLayoutBreakpoints {
  readonly isNarrowToc: boolean
  readonly showWordCount: boolean
  readonly showZoom: boolean
  readonly showViewSwitch: boolean
  readonly showSourceLabel: boolean
  readonly compactExport: boolean
}

function computeDocBreakpoints(width: number): DocLayoutBreakpoints {
  return {
    isNarrowToc: width > 0 && width < TOC_DOCK_MIN_WIDTH,
    showWordCount: width >= 740,
    showZoom: width >= 660,
    showViewSwitch: width >= 520,
    showSourceLabel: width >= 600,
    compactExport: width > 0 && width < 460,
  }
}

function sameDocBreakpoints(a: DocLayoutBreakpoints, b: DocLayoutBreakpoints): boolean {
  return (
    a.isNarrowToc === b.isNarrowToc
    && a.showWordCount === b.showWordCount
    && a.showZoom === b.showZoom
    && a.showViewSwitch === b.showViewSwitch
    && a.showSourceLabel === b.showSourceLabel
    && a.compactExport === b.compactExport
  )
}

function clampZoom(value: number): number {
  return Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value)) * 100) / 100
}

export function createDocumentTabComponent(deps: {
  readonly bridge: ArtifactsClientBridge
  readonly messages: MessageScope
  readonly logger: AppLogger
  readonly invalidate: () => void
}) {
  const { bridge, messages: scope, logger, invalidate } = deps

  return function DocumentTab({ tab }: { tab: FeatureTab<ArtifactTabData> }) {
    const { t, locale } = useMessages(scope)
    const currentLocale = locale()
    const { showNotice } = useShellNotice()
    const chat = useChat()
    const artifactId = tab.data.artifactId

    const [snapshot, setSnapshot] = useState<DocumentSnapshot | null>(null)
    const [loading, setLoading] = useState(true)
    const [errorKind, setErrorKind] = useState<'notFound' | 'failed' | null>(null)

    const [tocOpen, setTocOpen] = useState(false)
    const [breakpoints, setBreakpoints] = useState<DocLayoutBreakpoints>(() => computeDocBreakpoints(0))
    const [viewMode, setViewMode] = useState<'flow' | 'paper'>('flow')
    const [editMode, setEditMode] = useState<'read' | 'source'>('read')
    const [zoom, setZoom] = useState(1)
    const [activeSectionId, setActiveSectionId] = useState('')

    // 标题双击内联重命名
    const [renaming, setRenaming] = useState(false)
    const [titleDraft, setTitleDraft] = useState('')

    // Markdown 源码编辑器状态
    const [sourceDraft, setSourceDraft] = useState('')
    const [sourceDirty, setSourceDirty] = useState(false)
    const [sourceSaving, setSourceSaving] = useState(false)

    // 批注系统状态
    const [comments, setComments] = useState<ArtifactCommentThread[]>([])
    const [commentsOpen, setCommentsOpen] = useState(false)
    const [activeCommentId, setActiveCommentId] = useState<string | null>(null)
    const [pendingAnchor, setPendingAnchor] = useState<ArtifactCommentAnchor | null>(null)
    const [dispatching, setDispatching] = useState(false)

    const rootRef = useRef<HTMLDivElement>(null)
    const iframeRef = useRef<HTMLIFrameElement>(null)
    const iframeReadyRef = useRef(false)
    const tocUserClosedRef = useRef(false)
    const prevPanelWidthRef = useRef(0)
    const commentsOpenRef = useRef(false)
    commentsOpenRef.current = commentsOpen
    const visualResolversRef = useRef(
      new Map<string, (visuals: Record<string, DocumentVisualSnapshot>) => void>(),
    )
    const snapshotVersionRef = useRef<number>(1)

    const sections = snapshot?.sections ?? []
    const activeSection = useMemo(
      () => sections.find((s) => s.id === activeSectionId) ?? sections[0] ?? null,
      [sections, activeSectionId],
    )
    const title = snapshot?.meta.title ?? tab.data.title ?? t('doc.tabTitle')
    const paper = snapshot?.doc?.paper ?? 'a4'
    const viewerUrl = useMemo(
      () => (artifactId ? `ftai-artifact://${artifactId}/_stage/doc-view.html` : ''),
      [artifactId],
    )

    const draftComments = useMemo(() => comments.filter((c) => c.status === 'draft'), [comments])
    const unresolvedCount = useMemo(() => comments.filter((c) => c.status !== 'resolved').length, [comments])
    const unresolvedBySection = useMemo(() => {
      const counts = new Map<string, { total: number; hasDraft: boolean }>()
      for (const item of comments) {
        if (item.status === 'resolved') continue
        if (item.anchor.kind !== 'text-quote' && item.anchor.kind !== 'section') continue
        const prev = counts.get(item.anchor.sectionId) ?? { total: 0, hasDraft: false }
        counts.set(item.anchor.sectionId, {
          total: prev.total + 1,
          hasDraft: prev.hasDraft || item.status === 'draft',
        })
      }
      return counts
    }, [comments])

    const postToViewer = useCallback((payload: Record<string, unknown>) => {
      const win = iframeRef.current?.contentWindow
      if (!win) return
      try {
        win.postMessage({ channel: DOC_CHANNEL, ...payload }, '*')
      } catch {
        // 忽略沙箱 iframe 尚未就绪或已卸载
      }
    }, [])

    const loadSnapshot = useCallback(async () => {
      if (!bridge.isConnected()) return
      try {
        const snap = await bridge.readDocumentSnapshot(artifactId)
        snapshotVersionRef.current = snap.meta.version
        setSnapshot(snap)
        setErrorKind(null)
        setActiveSectionId((prev) => {
          if (prev && snap.sections.some((s) => s.id === prev)) return prev
          return snap.sections[0]?.id ?? ''
        })
        invalidate()
      } catch (error) {
        const code = (error as { code?: string }).code
        logger.warn('load document snapshot failed', { artifactId, error })
        setErrorKind(code === 'ftai-artifacts/not-found' ? 'notFound' : 'failed')
      } finally {
        setLoading(false)
      }
    }, [artifactId, invalidate])

    const loadComments = useCallback(async () => {
      if (!bridge.isConnected()) return
      try {
        const list = await bridge.listComments(artifactId, 'all')
        setComments(list)
      } catch (error) {
        logger.debug('load document comments failed', { artifactId, error })
      }
    }, [artifactId])

    useEffect(() => {
      setLoading(true)
      setErrorKind(null)
      void loadSnapshot()
      void loadComments()

      const offConn = bridge.subscribeConnection(() => {
        if (bridge.isConnected()) {
          void loadSnapshot()
          void loadComments()
        }
      })
      const offEvents = bridge.subscribeEvents((event) => {
        if (event.kind === 'artifact/deleted') {
          if (event.artifactId === artifactId) {
            setSnapshot(null)
            setErrorKind('notFound')
          }
          return
        }
        if (event.kind === 'artifact/comments-changed') {
          if (event.artifactId === artifactId) void loadComments()
          return
        }
        if (event.artifact.id === artifactId) {
          void loadSnapshot()
        }
      })
      return () => {
        offConn()
        offEvents()
      }
    }, [artifactId, loadSnapshot, loadComments])

    // 切换章节或刷新快照时同步源码编辑器内容（避免覆盖用户未保存草稿）
    useEffect(() => {
      if (!sourceDirty && activeSection) {
        setSourceDraft(activeSection.markdown)
      }
    }, [activeSection?.id, activeSection?.markdown, sourceDirty])

    // 切离阅读态时重置 iframe 就绪标记，切回阅读态重新挂载后由 ready/onLoad 重新同步
    useEffect(() => {
      if (editMode !== 'read') {
        iframeReadyRef.current = false
      }
    }, [editMode])

    // 当文档版本递增时通知阅读态 iframe 原地刷新（不强依赖 ready 标记，避免空态首载错过后续增量写入）
    useEffect(() => {
      if (editMode !== 'read' || !snapshot) return
      postToViewer({
        type: 'reload',
        viewMode,
        zoom,
        locale: currentLocale,
        hasDocCss: snapshot.hasDocCss,
        comments,
      })
    }, [snapshot?.meta.version, snapshot?.hasDocCss, editMode])

    // 同步视图模式 / 缩放 / 语言给沙箱
    useEffect(() => {
      if (editMode !== 'read' || !iframeReadyRef.current) return
      postToViewer({ type: 'set-view', viewMode, zoom, locale: currentLocale })
    }, [viewMode, zoom, currentLocale, editMode, postToViewer])

    // 同步批注高亮给沙箱
    useEffect(() => {
      if (editMode !== 'read' || !iframeReadyRef.current) return
      postToViewer({ type: 'sync-comments', comments })
    }, [comments, editMode, postToViewer])

    // 监听面板容器真实宽度：仅在跨越离散断点时更新 React 状态（拖拽普通像素 0 次重渲染），宽度不足自动收起大纲
    useEffect(() => {
      const node = rootRef.current
      if (!node) return
      const handleWidth = (width: number) => {
        if (width <= 0) return
        const prev = prevPanelWidthRef.current
        prevPanelWidthRef.current = width
        const nextBp = computeDocBreakpoints(width)
        setBreakpoints((cur) => (sameDocBreakpoints(cur, nextBp) ? cur : nextBp))

        if (prev === 0) {
          // 首次挂载：宽屏自动展开目录，窄屏默认收起让正文占满视野
          setTocOpen(width >= TOC_DOCK_MIN_WIDTH && !commentsOpenRef.current)
          return
        }
        if (prev >= TOC_DOCK_MIN_WIDTH && width < TOC_DOCK_MIN_WIDTH) {
          setTocOpen(false)
        } else if (prev < TOC_DOCK_MIN_WIDTH && width >= TOC_DOCK_MIN_WIDTH) {
          if (!tocUserClosedRef.current && !commentsOpenRef.current) {
            setTocOpen(true)
          }
        }
        if (width < DUAL_WING_MIN_WIDTH && commentsOpenRef.current) {
          setTocOpen(false)
        }
      }

      handleWidth(node.clientWidth)
      if (typeof ResizeObserver === 'undefined') return
      const observer = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect.width ?? node.clientWidth
        handleWidth(Math.round(w))
      })
      observer.observe(node)
      return () => observer.disconnect()
    }, [loading, errorKind])

    const { isNarrowToc, showWordCount, showZoom, showViewSwitch, showSourceLabel, compactExport } = breakpoints

    // 窄侧栏下打开批注抽屉与目录轨互斥，保证正文阅读区宽度充足
    const openCommentsDrawer = useCallback(() => {
      setCommentsOpen(true)
      const rootW = rootRef.current?.clientWidth ?? prevPanelWidthRef.current
      if (rootW > 0 && rootW < DUAL_WING_MIN_WIDTH) {
        setTocOpen(false)
      }
    }, [])

    const toggleToc = useCallback(() => {
      setTocOpen((prev) => {
        const next = !prev
        const rootW = rootRef.current?.clientWidth ?? prevPanelWidthRef.current
        if (rootW >= TOC_DOCK_MIN_WIDTH) {
          tocUserClosedRef.current = !next
        }
        if (next && rootW > 0 && rootW < DUAL_WING_MIN_WIDTH) {
          setCommentsOpen(false)
        }
        return next
      })
    }, [])

    const toggleCommentsDrawer = useCallback(() => {
      if (commentsOpen) {
        setCommentsOpen(false)
      } else {
        openCommentsDrawer()
      }
    }, [commentsOpen, openCommentsDrawer])

    // 监听沙箱 iframe 发回的划词批注、块级编辑、点击批注、滚动章节与图表截图消息
    useEffect(() => {
      const handleMessage = (event: MessageEvent) => {
        if (event.source !== iframeRef.current?.contentWindow) return
        const data = event.data as Record<string, unknown> | null
        if (!data || data.channel !== DOC_CHANNEL) return

        if (data.type === 'ready') {
          iframeReadyRef.current = true
          if ((data.sectionCount === 0 && sections.length > 0) || snapshot?.hasDocCss) {
            postToViewer({
              type: 'reload',
              viewMode,
              zoom,
              locale: currentLocale,
              hasDocCss: snapshot?.hasDocCss ?? false,
              comments,
            })
          } else {
            postToViewer({ type: 'set-view', viewMode, zoom, locale: currentLocale })
            postToViewer({ type: 'sync-comments', comments })
          }
          return
        }

        if (data.type === 'active-section' && typeof data.sectionId === 'string') {
          setActiveSectionId(data.sectionId)
          return
        }

        if (data.type === 'quote-select' && data.anchor && typeof data.anchor === 'object') {
          setPendingAnchor(data.anchor as ArtifactCommentAnchor)
          openCommentsDrawer()
          return
        }

        if (data.type === 'comment-click' && typeof data.commentId === 'string') {
          setActiveCommentId(data.commentId)
          openCommentsDrawer()
          return
        }

        if (data.type === 'visuals-captured' && typeof data.requestId === 'string') {
          const resolver = visualResolversRef.current.get(data.requestId)
          if (resolver) {
            visualResolversRef.current.delete(data.requestId)
            resolver((data.visuals ?? {}) as Record<string, DocumentVisualSnapshot>)
          }
          return
        }

        if (
          data.type === 'block-commit'
          && typeof data.sectionId === 'string'
          && typeof data.startLine === 'number'
          && typeof data.endLine === 'number'
          && typeof data.newMarkdown === 'string'
        ) {
          const expectedSlice = typeof data.expectedSlice === 'string' ? data.expectedSlice : undefined
          void (async () => {
            try {
              const res = await bridge.patchDocumentBlock(
                artifactId,
                snapshotVersionRef.current,
                data.sectionId as string,
                data.startLine as number,
                data.endLine as number,
                data.newMarkdown as string,
                expectedSlice,
              )
              snapshotVersionRef.current = res.meta.version
              showNotice('success', t('edit.textSaved'))
              await loadSnapshot()
            } catch (error) {
              const code = (error as { code?: string }).code
              logger.warn('patch document block failed', { artifactId, error })
              showNotice('error', code === 'ftai-artifacts/conflict' ? t('edit.textConflict') : t('edit.textFailed'))
              await loadSnapshot()
            }
          })()
        }
      }

      window.addEventListener('message', handleMessage)
      return () => window.removeEventListener('message', handleMessage)
    }, [artifactId, comments, currentLocale, loadSnapshot, openCommentsDrawer, postToViewer, sections.length, showNotice, snapshot?.hasDocCss, t, viewMode, zoom])

    // 导出 Word 前向阅读态 iframe 抓取 ECharts/Mermaid 高清截图（源码模式或超时时优雅回退空表）
    const captureVisuals = useCallback((): Promise<Record<string, DocumentVisualSnapshot>> => {
      if (editMode !== 'read' || !iframeRef.current?.contentWindow || !iframeReadyRef.current) {
        return Promise.resolve({})
      }
      return new Promise((resolve) => {
        const requestId = `vis_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        const timer = window.setTimeout(() => {
          visualResolversRef.current.delete(requestId)
          resolve({})
        }, 3500)
        visualResolversRef.current.set(requestId, (visuals) => {
          window.clearTimeout(timer)
          resolve(visuals)
        })
        postToViewer({ type: 'capture-visuals', requestId })
      })
    }, [editMode, postToViewer])

    const handleCommitRename = async () => {
      setRenaming(false)
      const trimmed = titleDraft.trim()
      if (!trimmed || trimmed === title) return
      try {
        await bridge.renameArtifact(artifactId, trimmed)
        await loadSnapshot()
      } catch (error) {
        logger.warn('rename document failed', { artifactId, error })
        showNotice('error', t('stage.renameFailed'))
      }
    }

    const handleSaveSource = useCallback(async () => {
      if (!activeSection || sourceSaving || !sourceDirty) return
      setSourceSaving(true)
      try {
        const res = await bridge.writeDocumentSection(
          artifactId,
          snapshotVersionRef.current,
          activeSection.id,
          sourceDraft,
        )
        snapshotVersionRef.current = res.meta.version
        setSourceDirty(false)
        showNotice('success', t('doc.sourceSaved'))
        await loadSnapshot()
      } catch (error) {
        const code = (error as { code?: string }).code
        logger.warn('save document section failed', { artifactId, error })
        showNotice('error', code === 'ftai-artifacts/conflict' ? t('edit.textConflict') : t('edit.textFailed'))
      } finally {
        setSourceSaving(false)
      }
    }, [activeSection, artifactId, loadSnapshot, showNotice, sourceDirty, sourceDraft, sourceSaving, t])

    const resolveTargetSessionId = useCallback((): string | null => {
      return chat.sessionId ?? snapshot?.meta.sessionId ?? null
    }, [chat.sessionId, snapshot?.meta.sessionId])

    const dispatchThreadsToChat = useCallback(
      (threads: readonly ArtifactCommentThread[]) => {
        if (threads.length === 0) return
        const targetSessionId = resolveTargetSessionId()
        if (!targetSessionId) {
          showNotice('error', t('comments.noSession'))
          return
        }
        const message = formatCommentsForChatDispatch({
          artifactId,
          artifactTitle: title,
          artifactType: 'document',
          sections,
          threads,
          isZh: currentLocale.startsWith('zh'),
        })
        showNotice('success', t('comments.dispatched', { count: threads.length }))
        void chat.sendMessage(targetSessionId, message).catch((error) => {
          logger.warn('dispatch document comments to chat failed', { artifactId, error })
          showNotice('error', t('comments.actionFailed'))
        })
      },
      [artifactId, chat, currentLocale, resolveTargetSessionId, sections, showNotice, t, title],
    )

    const handleCreateComment = useCallback(
      async (anchor: ArtifactCommentAnchor, body: string, sendNow: boolean) => {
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
          logger.warn('create document comment failed', { artifactId, error })
          showNotice('error', t('comments.actionFailed'))
        }
      },
      [artifactId, dispatchThreadsToChat, loadComments, showNotice, t],
    )

    const handleSendAllDrafts = useCallback(async () => {
      if (draftComments.length === 0 || dispatching) return
      const targetSessionId = resolveTargetSessionId()
      if (!targetSessionId) {
        showNotice('error', t('comments.noSession'))
        return
      }
      setDispatching(true)
      try {
        const submitted = await bridge.submitComments(
          artifactId,
          draftComments.map((item) => item.id),
        )
        await loadComments()
        if (submitted.length > 0) {
          dispatchThreadsToChat(submitted)
        }
      } catch (error) {
        logger.warn('submit document drafts failed', { artifactId, error })
        showNotice('error', t('comments.actionFailed'))
      } finally {
        setDispatching(false)
      }
    }, [artifactId, dispatchThreadsToChat, dispatching, draftComments, loadComments, resolveTargetSessionId, showNotice, t])

    const handleSendSingleDraft = useCallback(
      async (commentId: string) => {
        if (dispatching) return
        const targetSessionId = resolveTargetSessionId()
        if (!targetSessionId) {
          showNotice('error', t('comments.noSession'))
          return
        }
        setDispatching(true)
        try {
          const submitted = await bridge.submitComments(artifactId, [commentId])
          await loadComments()
          if (submitted.length > 0) {
            dispatchThreadsToChat(submitted)
          }
        } catch (error) {
          logger.warn('submit single document draft failed', { artifactId, error })
          showNotice('error', t('comments.actionFailed'))
        } finally {
          setDispatching(false)
        }
      },
      [artifactId, dispatchThreadsToChat, dispatching, loadComments, resolveTargetSessionId, showNotice, t],
    )

    const handleUpdateDraft = useCallback(
      async (commentId: string, body: string) => {
        try {
          await bridge.updateCommentDraft(artifactId, commentId, body)
          await loadComments()
        } catch (error) {
          logger.warn('update document draft failed', { artifactId, error })
          showNotice('error', t('comments.actionFailed'))
        }
      },
      [artifactId, loadComments, showNotice, t],
    )

    const handleReplyComment = useCallback(
      async (commentId: string, body: string, sendToAi: boolean) => {
        try {
          const updated = await bridge.replyComment(artifactId, commentId, body, true)
          await loadComments()
          if (sendToAi) {
            dispatchThreadsToChat([updated])
          }
        } catch (error) {
          logger.warn('reply document comment failed', { artifactId, error })
          showNotice('error', t('comments.actionFailed'))
        }
      },
      [artifactId, dispatchThreadsToChat, loadComments, showNotice, t],
    )

    const handleSetCommentStatus = useCallback(
      async (commentId: string, status: 'open' | 'resolved') => {
        try {
          await bridge.setCommentStatus(artifactId, commentId, status)
          await loadComments()
        } catch (error) {
          logger.warn('set document comment status failed', { artifactId, error })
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
          logger.warn('delete document comment failed', { artifactId, error })
          showNotice('error', t('comments.actionFailed'))
        }
      },
      [activeCommentId, artifactId, loadComments, showNotice, t],
    )

    const handleSelectComment = useCallback(
      (thread: ArtifactCommentThread) => {
        setActiveCommentId(thread.id)
        if (thread.anchor.kind !== 'text-quote' && thread.anchor.kind !== 'section') return
        setActiveSectionId(thread.anchor.sectionId)
        if (editMode === 'read') {
          postToViewer({
            type: 'focus-comment',
            commentId: thread.id,
            sectionId: thread.anchor.sectionId,
          })
        }
      },
      [editMode, postToViewer],
    )

    const handleAddSectionComment = useCallback(() => {
      if (!activeSection) return
      setPendingAnchor({
        kind: 'section',
        sectionId: activeSection.id,
        ...(activeSection.title ? { heading: activeSection.title } : {}),
      })
      openCommentsDrawer()
    }, [activeSection, openCommentsDrawer])

    const handleJumpToHeading = useCallback(
      (sectionId: string, headingId?: string) => {
        if (isNarrowToc) {
          setTocOpen(false)
        }
        if (editMode === 'source') {
          if (sourceDirty) {
            void handleSaveSource().then(() => setActiveSectionId(sectionId))
          } else {
            setActiveSectionId(sectionId)
          }
          return
        }
        setActiveSectionId(sectionId)
        postToViewer({ type: 'scroll-to-heading', sectionId, ...(headingId ? { headingId } : {}) })
      },
      [editMode, handleSaveSource, isNarrowToc, postToViewer, sourceDirty],
    )

    if (loading) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
          <IconLoader2 className="size-5 animate-spin" aria-hidden="true" />
          <span className="text-xs">{t('doc.loading')}</span>
        </div>
      )
    }

    if (errorKind) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-muted-foreground">
          <IconAlertTriangle className="size-7 text-warning" aria-hidden="true" />
          <p className="text-sm text-foreground">
            {errorKind === 'notFound' ? t('doc.notFound') : t('doc.loadFailed')}
          </p>
          {errorKind === 'failed' && (
            <Button variant="outline" size="xs" onClick={() => void loadSnapshot()} className="gap-1.5">
              <IconRefresh className="size-3.5" aria-hidden="true" />
              <span>{t('stage.retry')}</span>
            </Button>
          )}
        </div>
      )
    }

    return (
      <div ref={rootRef} className="flex h-full min-h-0 flex-col bg-background">
        {/* 顶栏（按容器真实宽度渐进显隐控件，避免窄侧栏文字重叠或导出按钮被裁切） */}
        <header className="flex shrink-0 items-center justify-between gap-2 overflow-hidden border-b border-border-subtle bg-card px-2.5 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <Button
              variant={tocOpen ? 'secondary' : 'ghost'}
              size="icon-xs"
              onClick={toggleToc}
              title={t('doc.toggleToc')}
              aria-label={t('doc.toggleToc')}
              className="shrink-0"
            >
              <IconLayoutSidebar className="size-3.5" aria-hidden="true" />
            </Button>

            {renaming ? (
              <input
                type="text"
                autoFocus
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void handleCommitRename()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleCommitRename()
                  if (e.key === 'Escape') setRenaming(false)
                }}
                placeholder={t('doc.renamePlaceholder')}
                className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground outline-none"
              />
            ) : (
              <button
                type="button"
                onDoubleClick={() => {
                  setTitleDraft(title)
                  setRenaming(true)
                }}
                title={t('toolbar.renameHint')}
                className="min-w-0 truncate text-left text-xs font-medium text-foreground hover:text-primary"
              >
                {title}
              </button>
            )}

            {showWordCount && snapshot && snapshot.totalWordCount > 0 && (
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs tabular-nums text-muted-foreground">
                {t('doc.wordCount', { count: snapshot.totalWordCount })}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {/* 流式 / 纸张视图切换（仅阅读态且面板足够宽时显示） */}
            {editMode === 'read' && showViewSwitch && (
              <div className="flex items-center rounded-md border border-border/70 bg-muted/40 p-0.5">
                <button
                  type="button"
                  onClick={() => setViewMode('flow')}
                  className={`rounded px-1.5 py-0.5 text-2xs transition-colors ${
                    viewMode === 'flow'
                      ? 'bg-background font-medium text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {t('doc.viewFlow')}
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('paper')}
                  className={`rounded px-1.5 py-0.5 text-2xs transition-colors ${
                    viewMode === 'paper'
                      ? 'bg-background font-medium text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {t('doc.viewPaper')}
                </button>
              </div>
            )}

            {/* 缩放控件（仅阅读态且面板较宽时显示） */}
            {editMode === 'read' && showZoom && (
              <div className="flex items-center gap-0.5 rounded-md border border-border/70 bg-muted/30 px-0.5 py-0.5">
                <Button
                  variant="ghost"
                  size="icon-2xs"
                  disabled={zoom <= MIN_ZOOM}
                  onClick={() => setZoom((z) => clampZoom(z - ZOOM_STEP))}
                  title={t('toolbar.zoomOut')}
                  aria-label={t('toolbar.zoomOut')}
                >
                  <IconMinus className="size-3" aria-hidden="true" />
                </Button>
                <button
                  type="button"
                  onClick={() => setZoom(1)}
                  title={t('doc.zoomReset')}
                  className="min-w-9 rounded px-1 py-0.5 text-center text-3xs tabular-nums text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  {String(Math.round(zoom * 100))}%
                </button>
                <Button
                  variant="ghost"
                  size="icon-2xs"
                  disabled={zoom >= MAX_ZOOM}
                  onClick={() => setZoom((z) => clampZoom(z + ZOOM_STEP))}
                  title={t('toolbar.zoomIn')}
                  aria-label={t('toolbar.zoomIn')}
                >
                  <IconPlus className="size-3" aria-hidden="true" />
                </Button>
              </div>
            )}

            {/* 阅读 / 源码编辑切换 */}
            <Button
              variant={editMode === 'source' ? 'secondary' : 'ghost'}
              size={showSourceLabel ? 'xs' : 'icon-xs'}
              disabled={sections.length === 0}
              onClick={() => {
                if (editMode === 'source' && sourceDirty) {
                  void handleSaveSource().then(() => setEditMode('read'))
                } else {
                  if (activeSection) setSourceDraft(activeSection.markdown)
                  setSourceDirty(false)
                  setEditMode((m) => (m === 'read' ? 'source' : 'read'))
                }
              }}
              className={showSourceLabel ? 'gap-1 text-2xs' : ''}
              title={editMode === 'read' ? t('doc.editSource') : t('doc.backToRead')}
              aria-label={editMode === 'read' ? t('doc.editSource') : t('doc.backToRead')}
            >
              {editMode === 'read' ? (
                <>
                  <IconCode className="size-3.5" aria-hidden="true" />
                  {showSourceLabel && <span>{t('doc.editSourceShort')}</span>}
                </>
              ) : (
                <>
                  <IconBook className="size-3.5" aria-hidden="true" />
                  {showSourceLabel && <span>{t('doc.backToRead')}</span>}
                </>
              )}
            </Button>

            {/* 抽屉收起时若有待发批注草稿，提供快捷一键发送 */}
            {!commentsOpen && draftComments.length > 0 && (
              <Button
                variant="default"
                size="xs"
                disabled={dispatching}
                onClick={() => void handleSendAllDrafts()}
                className="gap-1 text-2xs"
              >
                <IconSend className="size-3" aria-hidden="true" />
                <span>{t('toolbar.sendDraftsShort', { count: draftComments.length })}</span>
              </Button>
            )}

            {/* 批注抽屉开关 */}
            <Button
              variant={commentsOpen ? 'secondary' : 'ghost'}
              size="xs"
              onClick={toggleCommentsDrawer}
              title={t('toolbar.commentsDrawer')}
              aria-label={t('toolbar.commentsDrawer')}
              className="relative gap-1 px-1.5"
            >
              <IconMessageCircle className="size-3.5" aria-hidden="true" />
              {unresolvedCount > 0 && (
                <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-3xs font-medium tabular-nums text-primary">
                  {String(unresolvedCount)}
                </span>
              )}
            </Button>

            {/* 复制 Markdown + PDF / Word / Markdown 导出菜单 */}
            <DocumentExportMenu
              artifactId={artifactId}
              title={title}
              paper={paper}
              disabled={sections.length === 0}
              compact={compactExport}
              bridge={bridge}
              messages={scope}
              logger={logger}
              onCaptureVisuals={captureVisuals}
            />
          </div>
        </header>

        {/* 主工作区：左侧大纲（宽屏停靠 / 窄屏浮层覆盖）+ 中间文档/源码 + 右侧批注抽屉 */}
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {tocOpen && isNarrowToc && (
            <button
              type="button"
              aria-label={t('doc.toggleToc')}
              onClick={() => setTocOpen(false)}
              className="absolute inset-0 z-10 bg-foreground/10"
            />
          )}
          {tocOpen && (
            <aside
              className={
                isNarrowToc
                  ? 'absolute inset-y-0 left-0 z-20 flex w-56 flex-col border-r border-border-subtle bg-card shadow-lg'
                  : 'flex w-52 shrink-0 flex-col border-r border-border-subtle bg-card/60'
              }
            >
              <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-3 py-2">
                <span className="text-2xs font-medium text-muted-foreground">{t('doc.outlineTitle')}</span>
                <span className="text-3xs tabular-nums text-muted-foreground">
                  {t('summary.sectionCount', { count: sections.length })}
                </span>
              </div>
              <ScrollArea className="min-h-0 flex-1">
                <nav className="flex flex-col gap-0.5 p-2">
                  {sections.length === 0 ? (
                    <div className="px-2 py-6 text-center text-2xs text-muted-foreground">
                      {t('doc.building')}
                    </div>
                  ) : (
                    sections.map((section) => {
                      const isActive = section.id === activeSection?.id
                      const badge = unresolvedBySection.get(section.id)
                      return (
                        <div key={section.id} className="flex flex-col">
                          <button
                            type="button"
                            onClick={() => handleJumpToHeading(section.id)}
                            className={`flex items-center justify-between gap-1.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
                              isActive
                                ? 'bg-primary/10 font-medium text-primary'
                                : 'text-foreground hover:bg-muted'
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <IconFileText className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
                              <span className="truncate">{section.title}</span>
                            </span>
                            {badge && badge.total > 0 && (
                              <span
                                className={`shrink-0 rounded-full px-1.5 py-0.5 text-3xs font-medium tabular-nums ${
                                  badge.hasDraft
                                    ? 'bg-warning/20 text-warning'
                                    : 'bg-primary/15 text-primary'
                                }`}
                              >
                                {String(badge.total)}
                              </span>
                            )}
                          </button>
                          {section.headings.length > 1 && (
                            <div className="ml-4 flex flex-col border-l border-border-subtle pl-2">
                              {section.headings.slice(1).map((h) => (
                                <button
                                  key={h.id}
                                  type="button"
                                  onClick={() => handleJumpToHeading(section.id, h.id)}
                                  className={`truncate rounded px-1.5 py-1 text-left text-2xs text-muted-foreground hover:bg-muted hover:text-foreground ${
                                    h.level >= 3 ? 'pl-3' : ''
                                  }`}
                                >
                                  {h.text}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )
                    })
                  )}
                </nav>
              </ScrollArea>
            </aside>
          )}

          {/* 中间内容区：阅读沙箱 iframe 或 Markdown 源码编辑器 */}
          <main className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-muted/20">
            {editMode === 'read' ? (
              <iframe
                ref={iframeRef}
                src={viewerUrl}
                title={title}
                sandbox="allow-scripts allow-same-origin"
                className="h-full w-full flex-1 border-0"
                // 底色与沙箱页画布一致（流式白纸 / 分页灰底）：拖动面板时跨进程子帧晚一帧重绘，露出的也是同色而不是白边
                style={{ backgroundColor: viewMode === 'paper' ? DOC_PAPER_CANVAS_BG : DOC_FLOW_SURFACE_BG }}
              />
            ) : (
              <div className="flex min-h-0 flex-1 flex-col bg-background">
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-muted/30 px-3 py-1.5">
                  <div className="flex min-w-0 items-center gap-2 text-xs">
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      project/sections/{activeSection?.id ?? 'body'}.md
                    </span>
                    {sourceDirty && (
                      <span className="rounded bg-warning/15 px-1.5 py-0.5 text-3xs font-medium text-warning">
                        {t('doc.unsaved')}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="2xs"
                      disabled={!sourceDirty || sourceSaving}
                      onClick={() => {
                        if (activeSection) setSourceDraft(activeSection.markdown)
                        setSourceDirty(false)
                      }}
                    >
                      {t('comments.cancel')}
                    </Button>
                    <Button
                      variant="default"
                      size="2xs"
                      disabled={!sourceDirty || sourceSaving}
                      onClick={() => void handleSaveSource()}
                      className="gap-1"
                    >
                      <IconDeviceFloppy className="size-3.5" aria-hidden="true" />
                      <span>{sourceSaving ? t('notes.saving') : t('comments.save')}</span>
                    </Button>
                  </div>
                </div>
                <div className="flex min-h-0 flex-1 p-3">
                  <Textarea
                    value={sourceDraft}
                    onChange={(e) => {
                      setSourceDraft(e.target.value)
                      setSourceDirty(true)
                    }}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                        e.preventDefault()
                        void handleSaveSource()
                      }
                    }}
                    className="h-full min-h-0 flex-1 resize-none font-mono text-xs leading-relaxed"
                    placeholder={t('doc.sourcePlaceholder')}
                  />
                </div>
              </div>
            )}
          </main>

          {/* 右侧批注抽屉（复用通用 CommentsPanel） */}
          {commentsOpen && (
            <CommentsPanel
              messages={scope}
              mode="document"
              sections={sections}
              activeSectionId={activeSection?.id ?? ''}
              comments={comments}
              activeCommentId={activeCommentId}
              pendingAnchor={pendingAnchor}
              dispatching={dispatching}
              onClose={() => setCommentsOpen(false)}
              onAddSlideComment={handleAddSectionComment}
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
      </div>
    )
  }
}
