import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  Textarea,
  useMessages,
  useShellNotice,
  type AppLogger,
} from '@ftai/plugin-sdk/app'
import type { FeatureTab, MessageScope } from '@ftai/plugin-sdk/features'
import { exportArtifactPdf, saveArtifactHtml } from '@ftai/plugin-sdk-internal/app'
import {
  IconChevronLeft,
  IconChevronRight,
  IconCode,
  IconFileTypePdf,
  IconMaximize,
  IconMessageCircle,
  IconMessageOff,
  IconMessagePlus,
  IconMinimize,
  IconNotes,
  IconX,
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
import { artifactOrigin, currentHostOrigin } from './workspace/runtime-origin.ts'
import {
  ArtifactSidebar,
  ArtifactStatus,
  ArtifactToolbar,
  CommentCountBadge,
  ExportMenu,
  PanelHeader,
  SendDraftsButton,
  ToolbarButton,
  ToolbarDivider,
  ZoomControl,
  type ExportMenuItem,
} from './workspace/shell.tsx'
import type { ArtifactTabData } from './workspace/tab-data.ts'
import { countUnresolvedBy, useArtifactComments } from './workspace/use-artifact-comments.ts'
import { useArtifactSnapshot } from './workspace/use-artifact-snapshot.ts'
import { MOTION } from './workspace/motion.ts'
import { useRevealActive } from './workspace/reveal.ts'
import { isEditableTarget, panelKey, SHORTCUT_LABELS, zoomAction, type KeyInput } from './workspace/shortcuts.ts'
import { useArtifactPanelLayout } from './workspace/use-panel-layout.ts'
import { clampZoom, wheelZoom, ZOOM_STEP } from './workspace/zoom.ts'

function buildStageUrl(params: {
  artifactId: string
  mode: 'stage' | 'thumb'
  slideId: string
  aspect: SlideAspect
  version: number
}): string {
  const hostOrigin = currentHostOrigin()
  const query = new URLSearchParams({
    mode: params.mode,
    slide: params.slideId,
    aspect: params.aspect,
    v: String(params.version),
    ...(params.mode === 'stage' && hostOrigin ? { hostOrigin } : {}),
  })
  return `${artifactOrigin(params.artifactId)}/_stage/stage.html?${query.toString()}`
}

export function createSlidesTabComponent(deps: {
  readonly bridge: ArtifactsClientBridge
  readonly messages: MessageScope
  readonly logger: AppLogger
  readonly invalidate: () => void
}) {
  const { bridge, messages: scope, logger, invalidate } = deps

  return function SlidesTab({ tab }: { tab: FeatureTab<ArtifactTabData> }) {
    const { t, n, locale } = useMessages(scope)
    const currentLocale = locale()
    const { showNotice } = useShellNotice()
    const artifactId = tab.data.artifactId

    const [activeSlideId, setActiveSlideId] = useState('')
    const [commentMode, setCommentMode] = useState(false)
    const prevReadySlideCountRef = useRef(0)
    // 换产物时回到初始：先于快照读取，避免沿用上一份的停留页
    useEffect(() => {
      prevReadySlideCountRef.current = 0
      setCommentMode(false)
    }, [artifactId])

    const { snapshot, loading, error, reload } = useArtifactSnapshot<SlidesSnapshot>({
      bridge,
      logger,
      artifactId,
      tabId: tab.id,
      read: (id) => bridge.readSlidesSnapshot(id),
      invalidate,
      onLoaded: (snap) => {
        const readySlides = snap.slides.filter((item) => item.exists)
        // 流式写入期间保持当前停留页不跳转；仅首次从空骨架产出页面或当前页被删除时切到首张可用页
        setActiveSlideId((prev) => {
          const prevStillExists = prev && snap.slides.some((item) => item.id === prev)
          if (prevReadySlideCountRef.current === 0 && readySlides.length > 0 && !prevStillExists) {
            return readySlides[0]!.id
          }
          if (prevStillExists) return prev
          return readySlides[0]?.id ?? snap.slides[0]?.id ?? ''
        })
        prevReadySlideCountRef.current = readySlides.length
      },
    })

    const aspect: SlideAspect = snapshot?.deck?.aspect ?? '16:9'
    const slides = snapshot?.slides ?? []
    const title = snapshot?.meta.title ?? tab.data.title ?? t('tabTitle')
    const version = snapshot?.meta.version ?? 1
    const activeIndex = useMemo(() => {
      if (!slides.length) return -1
      const idx = slides.findIndex((item) => item.id === activeSlideId)
      return idx >= 0 ? idx : 0
    }, [slides, activeSlideId])
    const activeSlide = activeIndex >= 0 ? slides[activeIndex] : undefined

    const layout = useArtifactPanelLayout(!loading && !error)
    const [notesOpen, setNotesOpen] = useState(false)
    const [isFullscreen, setIsFullscreen] = useState(false)
    const [zoom, setZoom] = useState(1)

    const [notesDraft, setNotesDraft] = useState('')
    const [notesFocused, setNotesFocused] = useState(false)
    // 备注从哪一页、哪份原文改起（聚焦编辑框时记下）。保存只写回这一页：当前页被删后回退到别的页时，备注不会跟着写到那一页上
    const notesBaseRef = useRef<{ slideId: string; notes: string } | null>(null)
    const [notesState, setNotesState] = useState<'idle' | 'saving' | 'saved'>('idle')

    const stageWrapRef = useRef<HTMLDivElement | null>(null)
    const stageIframeRef = useRef<HTMLIFrameElement | null>(null)
    const stageReadyRef = useRef(false)
    const pendingHighlightRef = useRef<string | null>(null)
    const notesSavedTimerRef = useRef<number | null>(null)
    // 翻页（含键盘与舞台里翻页）时缩略图栏跟到当前页
    const activeThumbRef = useRef<HTMLButtonElement | null>(null)
    useRevealActive(activeThumbRef, activeSlide?.id ?? null, layout.sidebarOpen && !isFullscreen)

    const formatDispatch = useCallback(
      (threads: readonly ArtifactCommentThread[]) =>
        formatCommentsForChatDispatch({
          artifactId,
          artifactTitle: title,
          artifactType: 'slides',
          slides,
          threads,
          isZh: currentLocale.startsWith('zh'),
        }),
      [artifactId, currentLocale, slides, title],
    )
    const review = useArtifactComments({
      bridge,
      logger,
      messages: scope,
      artifactId,
      fallbackSessionId: snapshot?.meta.sessionId,
      format: formatDispatch,
    })
    const { comments, activeCommentId, setActiveCommentId, pendingAnchor, setPendingAnchor } = review
    const unresolvedBySlide = useMemo(
      () =>
        countUnresolvedBy(comments, (anchor) =>
          anchor.kind === 'text-quote' || anchor.kind === 'section' ? null : anchor.slideId,
        ),
      [comments],
    )

    // 用户不在编辑时，把当前页的演讲者备注同步到编辑框
    useEffect(() => {
      if (!notesFocused) setNotesDraft(activeSlide?.notes ?? '')
    }, [activeSlide?.id, activeSlide?.notes, notesFocused])

    useEffect(() => {
      return () => {
        if (notesSavedTimerRef.current !== null) window.clearTimeout(notesSavedTimerRef.current)
      }
    }, [])

    // 全屏演示状态跟随浏览器全屏
    useEffect(() => {
      const onFullscreenChange = () => {
        const fullscreen = document.fullscreenElement === layout.rootRef.current
        setIsFullscreen(fullscreen)
        if (fullscreen) setCommentMode(false)
      }
      document.addEventListener('fullscreenchange', onFullscreenChange)
      return () => document.removeEventListener('fullscreenchange', onFullscreenChange)
    }, [layout.rootRef])

    const toggleFullscreen = useCallback(() => {
      const element = layout.rootRef.current
      if (!element) return
      if (document.fullscreenElement === element) void document.exitFullscreen?.()
      else void element.requestFullscreen?.()
    }, [layout.rootRef])

    const postToStage = useCallback(
      (message: Record<string, unknown>) => {
        const win = stageIframeRef.current?.contentWindow
        if (!win || !stageReadyRef.current) return
        win.postMessage(message, artifactOrigin(artifactId))
      },
      [artifactId],
    )

    // 切换当前页或版本递增时，通知已就绪的舞台 iframe 原地热渲染（不刷新整帧）
    useEffect(() => {
      if (!activeSlide?.exists) return
      postToStage({ type: 'render', slideId: activeSlide.id, version, aspect, revealAllFragments: false })
    }, [activeSlide?.id, activeSlide?.exists, version, aspect, postToStage])

    // 缩放、演示态、批注模式与批注浮层同步给舞台（缩放在舞台页内完成）
    useEffect(() => {
      postToStage({ type: 'set-zoom', zoom })
    }, [zoom, postToStage])
    useEffect(() => {
      postToStage({ type: 'set-presentation-mode', presenting: isFullscreen })
    }, [isFullscreen, postToStage])
    useEffect(() => {
      postToStage({ type: 'set-comment-mode', enabled: !isFullscreen && commentMode })
    }, [commentMode, isFullscreen, postToStage])
    useEffect(() => {
      postToStage({ type: 'sync-comments', comments, activeCommentId, draftAnchor: pendingAnchor })
    }, [comments, activeCommentId, pendingAnchor, postToStage])

    const jumpToIndex = useCallback(
      (nextIndex: number) => {
        if (!slides.length) return
        const target = slides[Math.max(0, Math.min(slides.length - 1, nextIndex))]
        if (target) setActiveSlideId(target.id)
      },
      [slides],
    )

    // 先交给舞台推进分步动画，舞台没有可推进的再翻页（见 step-result）
    const stepNext = useCallback(() => {
      if (stageReadyRef.current && activeSlide?.exists) postToStage({ type: 'step-fragment', direction: 'next' })
      else jumpToIndex(activeIndex + 1)
    }, [activeIndex, activeSlide?.exists, jumpToIndex, postToStage])

    const stepPrev = useCallback(() => {
      if (stageReadyRef.current && activeSlide?.exists) postToStage({ type: 'step-fragment', direction: 'prev' })
      else jumpToIndex(activeIndex - 1)
    }, [activeIndex, activeSlide?.exists, jumpToIndex, postToStage])

    const zoomIn = useCallback(() => setZoom((prev) => clampZoom(prev + ZOOM_STEP)), [])
    const zoomOut = useCallback(() => setZoom((prev) => clampZoom(prev - ZOOM_STEP)), [])
    const resetZoom = useCallback(() => setZoom(1), [])
    const applyWheelZoom = useCallback(
      (deltaY: number) => {
        if (!isFullscreen) setZoom((prev) => wheelZoom(prev, deltaY))
      },
      [isFullscreen],
    )

    const handleSelectComment = useCallback(
      (thread: ArtifactCommentThread) => {
        setActiveCommentId(thread.id)
        if (thread.anchor.kind === 'text-quote' || thread.anchor.kind === 'section') return
        if (thread.anchor.slideId !== activeSlide?.id) {
          // 换页后等舞台渲染完再高亮（见 rendered）
          pendingHighlightRef.current = thread.id
          setActiveSlideId(thread.anchor.slideId)
        } else {
          postToStage({ type: 'highlight-comment', commentId: thread.id })
        }
      },
      [activeSlide?.id, postToStage, setActiveCommentId],
    )

    const handleAddSlideComment = useCallback(() => {
      if (!activeSlide?.id) return
      layout.openComments()
      setPendingAnchor({ kind: 'slide', slideId: activeSlide.id })
    }, [activeSlide?.id, layout.openComments, setPendingAnchor])

    // 舞台上双击改字后写回；冲突时重读，其他失败让舞台恢复原文
    const handleInlineTextCommit = useCallback(
      async (slideId: string, baseVersion: number, textPath: string, newText: string, expectedText: string) => {
        try {
          await bridge.patchSlideText(artifactId, baseVersion, slideId, textPath, newText, expectedText)
          showNotice('success', t('edit.textSaved'))
        } catch (cause) {
          const code = (cause as { code?: string } | null)?.code
          logger.warn('patch slide static text failed', { artifactId, slideId, textPath, error: cause })
          if (code === 'ftai-artifacts/conflict') {
            showNotice('error', t('edit.textConflict'))
            void reload()
          } else {
            postToStage({ type: 'text-revert', textPath, originalText: expectedText })
            showNotice('error', t('edit.textFailed'))
          }
        }
      },
      [artifactId, postToStage, reload, showNotice, t],
    )

    const commitSpeakerNotes = useCallback(async () => {
      const base = notesBaseRef.current
      if (!base || notesDraft.trim() === base.notes.trim()) return
      // 改起的那一页已被删掉或备注被别处改过（重读后快照变了）时按冲突处理：不写到别的页上，也不覆盖别人的改动。
      // 写回时的版本号随重读前进，只防重读之后的并发写入，页级的冲突要在这里先挡住。
      const slide = slides.find((item) => item.id === base.slideId)
      if (!slide?.exists || (slide.notes ?? '') !== base.notes) {
        showNotice('error', t('edit.textConflict'))
        return
      }
      setNotesState('saving')
      try {
        await bridge.patchSlideNotes(artifactId, version, base.slideId, notesDraft)
        // 还在编辑框里（Cmd+Enter 保存）时接着改，下一次以刚存的内容为原文；宿主存的是去掉首尾空白的备注，读回来也是
        notesBaseRef.current = { slideId: base.slideId, notes: notesDraft.trim() }
        setNotesState('saved')
        if (notesSavedTimerRef.current !== null) window.clearTimeout(notesSavedTimerRef.current)
        notesSavedTimerRef.current = window.setTimeout(() => {
          setNotesState('idle')
          notesSavedTimerRef.current = null
        }, 1600)
      } catch (cause) {
        setNotesState('idle')
        const code = (cause as { code?: string } | null)?.code
        logger.warn('patch speaker notes failed', { artifactId, slideId: base.slideId, error: cause })
        showNotice('error', code === 'ftai-artifacts/conflict' ? t('edit.textConflict') : t('notes.saveFailed'))
        if (code === 'ftai-artifacts/conflict') void reload()
      }
    }, [artifactId, notesDraft, reload, showNotice, slides, t, version])

    /**
     * 舞台与面板共用的快捷键（舞台 iframe 里的按键经消息转来）：翻页、全屏、批注模式、缩放与 Esc。返回是否处理。
     * Esc 由近及远逐层退出：全屏 → 待写的批注 → 浮层侧栏 → 批注模式（提示条写着 Esc 退出）→ 批注抽屉。
     */
    const handleShortcut = useCallback(
      (input: KeyInput): boolean => {
        const key = panelKey(input)
        if (key === null) return false
        if (key === 'Escape') {
          if (isFullscreen) void document.exitFullscreen?.()
          else if (pendingAnchor) setPendingAnchor(null)
          else if (layout.sidebarOverlay && layout.sidebarOpen) layout.closeSidebar()
          else if (commentMode) setCommentMode(false)
          else if (layout.commentsOpen) layout.closeComments()
          else return false
          return true
        }
        if (key === 'ArrowRight' || key === 'ArrowDown' || key === ' ' || key === 'PageDown') stepNext()
        else if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'PageUp') stepPrev()
        else if (key === 'f' || key === 'F') toggleFullscreen()
        else if (isFullscreen) return false
        else if (key === 'c' || key === 'C') setCommentMode((prev) => !prev)
        else {
          const action = zoomAction(key)
          if (action === 'in') zoomIn()
          else if (action === 'out') zoomOut()
          else if (action === 'reset') resetZoom()
          else return false
        }
        return true
      },
      [
        commentMode,
        isFullscreen,
        layout.closeComments,
        layout.closeSidebar,
        layout.commentsOpen,
        layout.sidebarOpen,
        layout.sidebarOverlay,
        pendingAnchor,
        resetZoom,
        setPendingAnchor,
        stepNext,
        stepPrev,
        toggleFullscreen,
        zoomIn,
        zoomOut,
      ],
    )

    // 舞台 iframe 发回的消息（校验来源与宿主源）
    useEffect(() => {
      const expectedOrigin = artifactOrigin(artifactId)
      const onMessage = (event: MessageEvent) => {
        if (event.origin !== expectedOrigin) return
        if (event.source !== stageIframeRef.current?.contentWindow) return
        const data = event.data as Record<string, unknown> | null
        if (!data || data.source !== 'ftai-slides-stage' || data.mode !== 'stage') return

        if (data.type === 'ready') {
          stageReadyRef.current = true
          postToStage({ type: 'set-zoom', zoom })
          postToStage({ type: 'set-presentation-mode', presenting: isFullscreen })
          postToStage({ type: 'set-comment-mode', enabled: !isFullscreen && commentMode })
          postToStage({ type: 'sync-comments', comments, activeCommentId, draftAnchor: pendingAnchor })
          if (activeSlide?.exists) {
            postToStage({ type: 'render', slideId: activeSlide.id, version, aspect, revealAllFragments: false })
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
          layout.openComments()
          return
        }
        if (data.type === 'comment-pin-click' && typeof data.commentId === 'string') {
          setActiveCommentId(data.commentId)
          layout.openComments()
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
          const baseVersion = typeof data.version === 'number' ? data.version : version
          void handleInlineTextCommit(data.slideId, baseVersion, data.textPath, data.newText, data.expectedText)
          return
        }
        if (data.type === 'step-result' && data.handled === false) {
          if (data.direction === 'next' && activeIndex < slides.length - 1) jumpToIndex(activeIndex + 1)
          else if (data.direction === 'prev' && activeIndex > 0) jumpToIndex(activeIndex - 1)
          return
        }
        if (data.type === 'keydown' && typeof data.key === 'string') {
          handleShortcut({
            key: data.key,
            metaKey: data.metaKey === true,
            ctrlKey: data.ctrlKey === true,
            altKey: data.altKey === true,
          })
          return
        }
        if (data.type === 'wheel-zoom' && typeof data.deltaY === 'number') {
          applyWheelZoom(data.deltaY)
          return
        }
        if (data.type === 'diagnostic' && data.diagnostic && typeof data.diagnostic === 'object') {
          // 客观记录溢出/脚本异常/资源加载失败信号，作为是否收敛 DSL 的量化依据
          logger.warn('[SlidesTelemetry]', data.diagnostic as SlideRuntimeDiagnostic)
        }
      }
      window.addEventListener('message', onMessage)
      return () => window.removeEventListener('message', onMessage)
    }, [
      activeCommentId,
      activeIndex,
      activeSlide?.exists,
      activeSlide?.id,
      applyWheelZoom,
      artifactId,
      aspect,
      commentMode,
      comments,
      handleInlineTextCommit,
      handleShortcut,
      isFullscreen,
      jumpToIndex,
      layout.openComments,
      pendingAnchor,
      postToStage,
      setActiveCommentId,
      setPendingAnchor,
      slides.length,
      version,
      zoom,
    ])

    // 舞台外层捕获 Ctrl/Cmd + 滚轮与触控板捏合
    useEffect(() => {
      const container = stageWrapRef.current
      if (!container) return
      const onWheel = (event: WheelEvent) => {
        if (!event.ctrlKey && !event.metaKey) return
        event.preventDefault()
        applyWheelZoom(event.deltaY)
      }
      container.addEventListener('wheel', onWheel, { passive: false })
      return () => container.removeEventListener('wheel', onWheel)
    }, [applyWheelZoom, loading, error])

    const handleRename = useCallback(
      async (next: string) => {
        try {
          await bridge.renameArtifact(artifactId, next)
        } catch (cause) {
          logger.warn('rename artifact failed', { artifactId, error: cause })
          showNotice('error', t('stage.renameFailed'))
        }
      },
      [artifactId, showNotice, t],
    )

    const stageInitialUrl = useMemo(() => {
      stageReadyRef.current = false
      return buildStageUrl({
        artifactId,
        mode: 'stage',
        slideId: activeSlide?.exists ? activeSlide.id : '',
        aspect,
        version: 1,
      })
      // 仅在切换产物时重建 iframe，换页与版本刷新走 postMessage 原地热更新
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [artifactId])

    const exportItems = useMemo(
      (): ExportMenuItem[] => [
        {
          key: 'pdf',
          icon: IconFileTypePdf,
          label: t('export.pdf'),
          successMessage: t('export.pdfSuccess'),
          run: () => exportArtifactPdf({ artifactId, title, aspect }),
        },
        {
          key: 'html',
          icon: IconCode,
          label: t('export.html'),
          successMessage: t('export.htmlSuccess'),
          run: async () => {
            const exported = await bridge.exportStandaloneHtml(artifactId)
            return saveArtifactHtml({ title: exported.title, html: exported.html })
          },
        },
      ],
      [artifactId, aspect, t, title],
    )

    if (loading) return <ArtifactStatus kind="progress" message={t('stage.loading')} />
    if (error) {
      return (
        <ArtifactStatus
          kind={error}
          message={error === 'not-found' ? t('stage.notFound') : t('stage.loadFailed')}
          retry={{ label: t('stage.retry'), onRetry: () => void reload() }}
        />
      )
    }

    const counter = slides.length > 0 ? `${String(activeIndex + 1)} / ${String(slides.length)}` : '0 / 0'
    return (
      <div
        ref={layout.rootRef}
        tabIndex={0}
        onKeyDown={(event) => {
          // 菜单等经 portal 渲染的浮层里的按键也沿 React 树冒泡到这里，由它们自己处理（如 Esc 关菜单）
          if (!event.currentTarget.contains(event.target as Node)) return
          if (isEditableTarget(event.target)) return
          if (handleShortcut(event)) event.preventDefault()
        }}
        className={`flex h-full min-h-0 flex-col bg-background text-foreground outline-none ${MOTION.fade}`}
      >
        {!isFullscreen && (
          <ArtifactToolbar
            sidebarLabel={t('toolbar.toggleSidebar')}
            sidebarOpen={layout.sidebarOpen}
            onToggleSidebar={layout.toggleSidebar}
            title={title}
            renameHint={t('toolbar.renameHint')}
            renamePlaceholder={t('toolbar.renamePlaceholder')}
            onRename={handleRename}
          >
            <ToolbarButton
              label={t('toolbar.prevSlide')}
              icon={IconChevronLeft}
              shortcut={SHORTCUT_LABELS.prev}
              disabled={activeIndex <= 0}
              onClick={stepPrev}
            />
            <span className="min-w-10 text-center text-xs tabular-nums text-muted-foreground">{counter}</span>
            <ToolbarButton
              label={t('toolbar.nextSlide')}
              icon={IconChevronRight}
              shortcut={SHORTCUT_LABELS.next}
              disabled={activeIndex < 0 || activeIndex >= slides.length - 1}
              onClick={stepNext}
            />
            <ToolbarDivider />
            {!layout.commentsOpen && review.draftCount > 0 && (
              <SendDraftsButton
                label={t('toolbar.sendDraftsShort', { count: review.draftCount })}
                compactLabel={String(review.draftCount)}
                compact={layout.compact}
                disabled={review.dispatching}
                onSend={() => void review.sendAllDrafts()}
              />
            )}
            {/* 浏览与批注是两种模式：按钮显示要切到的那一边，批注模式下另有提示条 */}
            <ToolbarButton
              label={commentMode ? t('comments.exitMode') : t('toolbar.annotateMode')}
              icon={commentMode ? IconMessageOff : IconMessagePlus}
              shortcut={SHORTCUT_LABELS.annotate}
              disabled={!activeSlide?.exists}
              onClick={() => setCommentMode((prev) => !prev)}
            />
            <ToolbarButton
              label={t('toolbar.commentsDrawer')}
              icon={IconMessageCircle}
              expanded={layout.commentsOpen}
              count={review.unresolvedCount}
              onClick={layout.toggleComments}
            />
            <ToolbarButton
              label={t('toolbar.speakerNotes')}
              icon={IconNotes}
              expanded={notesOpen}
              onClick={() => setNotesOpen((open) => !open)}
            />
            <ToolbarButton
              label={t('toolbar.fullscreen')}
              icon={IconMaximize}
              shortcut={SHORTCUT_LABELS.fullscreen}
              disabled={slides.length === 0}
              onClick={toggleFullscreen}
            />
            <ExportMenu
              items={exportItems}
              disabled={!slides.some((item) => item.exists)}
              compact={layout.compact}
              messages={scope}
              logger={logger}
              artifactId={artifactId}
            />
          </ArtifactToolbar>
        )}

        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {!isFullscreen && layout.sidebarOpen && (
            <ArtifactSidebar
              title={t('toolbar.slidesRail')}
              count={t('summary.slideCount', { count: n(slides.length) })}
              overlay={layout.sidebarOverlay}
              dismissLabel={t('toolbar.toggleSidebar')}
              onDismiss={layout.closeSidebar}
            >
              <div className="flex flex-col gap-2 p-2">
                {slides.map((slide, idx) => {
                  const selected = idx === activeIndex
                  const badge = unresolvedBySlide.get(slide.id)
                  return (
                    <div key={slide.id} className="flex flex-col gap-1">
                      {slide.sectionTitle && (
                        <div className="truncate px-1 pt-1 text-2xs font-medium text-muted-foreground">
                          {slide.sectionTitle}
                        </div>
                      )}
                      <button
                        ref={selected ? activeThumbRef : undefined}
                        type="button"
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => {
                          setActiveSlideId(slide.id)
                          if (layout.sidebarOverlay) layout.closeSidebar()
                        }}
                        className={`relative overflow-hidden rounded-md border bg-background text-left ${
                          selected ? 'border-primary' : 'border-border-subtle hover:border-border'
                        }`}
                      >
                        <div
                          className="relative w-full overflow-hidden bg-muted/40"
                          style={{ aspectRatio: aspect === '4:3' ? '4 / 3' : '16 / 9' }}
                        >
                          {slide.exists ? (
                            <iframe
                              title={slide.id}
                              src={buildStageUrl({ artifactId, mode: 'thumb', slideId: slide.id, aspect, version })}
                              sandbox="allow-scripts allow-same-origin"
                              loading="lazy"
                              tabIndex={-1}
                              className="pointer-events-none h-full w-full border-0"
                            />
                          ) : (
                            // 本页还在生成：骨架底色占位，不在每张小图上转圈
                            <div className="h-full w-full animate-pulse bg-muted motion-reduce:animate-none" />
                          )}
                          <span className="absolute bottom-1 left-1 rounded bg-background/85 px-1.5 py-0.5 text-2xs tabular-nums text-foreground">
                            {idx + 1}
                          </span>
                          {badge && badge.total > 0 && (
                            <span className="absolute top-1 right-1">
                              <CommentCountBadge total={badge.total} hasDraft={badge.hasDraft} solid />
                            </span>
                          )}
                        </div>
                      </button>
                    </div>
                  )
                })}
              </div>
            </ArtifactSidebar>
          )}

          <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
            {!isFullscreen && commentMode && activeSlide?.exists && (
              <div
                className={`absolute top-3 left-1/2 z-10 flex max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-2 rounded-full border border-border-subtle bg-background/95 py-0.5 pr-0.5 pl-3 text-xs text-foreground shadow-sm backdrop-blur ${MOTION.fade}`}
              >
                <IconMessagePlus className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span className="truncate">{t('comments.modeBanner')}</span>
                <Button variant="ghost" size="3xs" className="rounded-full" onClick={() => setCommentMode(false)}>
                  <IconX aria-hidden="true" />
                  <span>{t('comments.exitMode')}</span>
                </Button>
              </div>
            )}

            <div
              ref={stageWrapRef}
              className={`flex min-h-0 flex-1 overflow-hidden ${isFullscreen ? 'bg-foreground' : 'bg-muted/40'}`}
            >
              {slides.length === 0 ? (
                <ArtifactStatus kind="progress" message={t('stage.building')} />
              ) : !activeSlide?.exists ? (
                <ArtifactStatus kind="progress" message={t('stage.slidePending')} />
              ) : (
                // iframe 铺满舞台区且背景透明：等比适配、留白与缩放滚动都在舞台页内完成，拖动面板时宿主不再逐帧改 iframe 尺寸
                <iframe
                  ref={stageIframeRef}
                  title={title}
                  src={stageInitialUrl}
                  sandbox="allow-scripts allow-same-origin"
                  className="block h-full w-full border-0"
                />
              )}
            </div>

            {!isFullscreen && activeSlide?.exists && (
              <ZoomControl
                zoom={zoom}
                onZoomIn={zoomIn}
                onZoomOut={zoomOut}
                onReset={resetZoom}
                labels={{ zoomIn: t('toolbar.zoomIn'), zoomOut: t('toolbar.zoomOut'), reset: t('toolbar.zoomReset') }}
              />
            )}

            {/* 全屏演示的浮动控制条，与缩放条同一胶囊样式 */}
            {isFullscreen && (
              <div
                className={`absolute right-4 bottom-4 flex items-center gap-0.5 rounded-full border border-border-subtle bg-background/90 p-0.5 shadow-md backdrop-blur ${MOTION.fade}`}
              >
                <PresentButton label={t('toolbar.prevSlide')} disabled={activeIndex <= 0} onClick={stepPrev}>
                  <IconChevronLeft aria-hidden="true" />
                </PresentButton>
                <span className="min-w-10 text-center text-xs tabular-nums text-foreground">{counter}</span>
                <PresentButton
                  label={t('toolbar.nextSlide')}
                  disabled={activeIndex < 0 || activeIndex >= slides.length - 1}
                  onClick={stepNext}
                >
                  <IconChevronRight aria-hidden="true" />
                </PresentButton>
                <PresentButton label={t('toolbar.exitFullscreen')} onClick={toggleFullscreen}>
                  <IconMinimize aria-hidden="true" />
                </PresentButton>
              </div>
            )}
          </div>

          {!isFullscreen && layout.commentsOpen && (
            <CommentsPanel
              messages={scope}
              slides={slides}
              activeSlideId={activeSlide?.id ?? ''}
              comments={comments}
              activeCommentId={activeCommentId}
              pendingAnchor={pendingAnchor}
              dispatching={review.dispatching}
              onClose={layout.closeComments}
              onAddSlideComment={handleAddSlideComment}
              onCancelPending={() => setPendingAnchor(null)}
              onSelectComment={handleSelectComment}
              {...review.panelHandlers}
            />
          )}
        </div>

        {/* 底部演讲者备注（就地编辑，经乐观并发写回 `<aside>`） */}
        {!isFullscreen && notesOpen && (
          <div className={`flex shrink-0 flex-col border-t border-border-subtle bg-background ${MOTION.footer}`}>
            <PanelHeader title={t('notes.title')}>
              {notesState !== 'idle' && (
                <span className={`text-2xs ${notesState === 'saved' ? 'text-success' : 'text-muted-foreground'}`}>
                  {notesState === 'saving' ? t('notes.saving') : t('notes.saved')}
                </span>
              )}
            </PanelHeader>
            <div className="px-3 py-2">
              <Textarea
                rows={3}
                disabled={!activeSlide?.exists}
                value={notesDraft}
                placeholder={t('notes.placeholder')}
                onFocus={() => {
                  // 没聚焦时编辑框一直跟着当前页同步，聚焦这一刻的内容就是这一页的原文
                  notesBaseRef.current = activeSlide ? { slideId: activeSlide.id, notes: activeSlide.notes ?? '' } : null
                  setNotesFocused(true)
                }}
                onChange={(event) => setNotesDraft(event.target.value)}
                onBlur={() => {
                  setNotesFocused(false)
                  void commitSpeakerNotes()
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault()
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

/**
 * 全屏演示控制条上的按钮：与顶栏同一档 28px 图标按钮，胶囊内用圆形。
 * 不挂 Tooltip：提示浮层挂在全屏元素之外，全屏时显示不出来，只留 aria-label。
 */
function PresentButton(props: {
  readonly label: string
  readonly disabled?: boolean
  readonly onClick: () => void
  readonly children: ReactNode
}) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="rounded-full"
      disabled={props.disabled}
      onClick={props.onClick}
      aria-label={props.label}
    >
      {props.children}
    </Button>
  )
}
