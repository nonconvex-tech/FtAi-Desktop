import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge,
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
  SlideItemInfo,
  SlideRuntimeDiagnostic,
  SlidesSnapshot,
} from '../types.ts'
import { formatCommentsForChatDispatch } from './comment-dispatch.ts'
import { CommentsPanel } from './CommentsPanel.tsx'
import { hasErrorCode, type ArtifactsClientBridge } from './remote-store.ts'
import { artifactOrigin, currentHostOrigin } from './workspace/runtime-origin.ts'
import {
  ArtifactSidebar,
  ArtifactStatus,
  ArtifactToolbar,
  CanvasPill,
  CanvasPillHint,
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

/** 幻灯片批注锚点（整页、点、区域）都带 slideId。界面一半只能类型引用宿主的 types.ts，运行时判断写在这一侧。 */
type SlideCommentAnchor = Extract<ArtifactCommentAnchor, { readonly slideId: string }>

function isSlideAnchor(anchor: ArtifactCommentAnchor): anchor is SlideCommentAnchor {
  return anchor.kind !== 'text-quote' && anchor.kind !== 'section'
}

function buildStageUrl(params: {
  artifactId: string
  mode: 'stage' | 'thumb'
  slideId: string
  aspect: SlideAspect
  version: number
}): string {
  const query = new URLSearchParams({
    mode: params.mode,
    slide: params.slideId,
    aspect: params.aspect,
    v: String(params.version),
    ...(params.mode === 'stage' ? { hostOrigin: currentHostOrigin() } : {}),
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
    // 舞台 iframe 发出 ready 后记下它的窗口：新建的 iframe 窗口不同，所有向舞台同步的 effect 随之重发
    const [stageWindow, setStageWindow] = useState<Window | null>(null)
    // 换产物时回到初始：先于快照读取，避免沿用上一份的停留页
    useEffect(() => {
      setStageWindow(null)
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
        // 流式写入期间保持当前停留页不跳转；当前页不存在（首次产出页面或被删除）时切到首张可用页
        setActiveSlideId((prev) => {
          if (prev && snap.slides.some((item) => item.id === prev)) return prev
          return snap.slides.find((item) => item.exists)?.id ?? snap.slides[0]?.id ?? ''
        })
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
    const canPrev = activeIndex > 0
    const canNext = activeIndex >= 0 && activeIndex < slides.length - 1

    const layout = useArtifactPanelLayout(!loading && !error)
    const [notesOpen, setNotesOpen] = useState(false)
    const [isFullscreen, setIsFullscreen] = useState(false)
    const [zoom, setZoom] = useState(1)

    const stageWrapRef = useRef<HTMLDivElement | null>(null)
    const stageIframeRef = useRef<HTMLIFrameElement | null>(null)
    const pendingHighlightRef = useRef<string | null>(null)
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
        countUnresolvedBy(comments, (anchor) => (isSlideAnchor(anchor) ? anchor.slideId : null)),
      [comments],
    )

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
        stageWindow?.postMessage(message, artifactOrigin(artifactId))
      },
      [artifactId, stageWindow],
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
        const target = slides[nextIndex]
        if (target) setActiveSlideId(target.id)
      },
      [slides],
    )

    // 先交给舞台推进分步动画，舞台没有可推进的再翻页（见 step-result）
    const stepNext = useCallback(() => {
      if (stageWindow && activeSlide?.exists) postToStage({ type: 'step-fragment', direction: 'next' })
      else jumpToIndex(activeIndex + 1)
    }, [activeIndex, activeSlide?.exists, jumpToIndex, postToStage, stageWindow])

    const stepPrev = useCallback(() => {
      if (stageWindow && activeSlide?.exists) postToStage({ type: 'step-fragment', direction: 'prev' })
      else jumpToIndex(activeIndex - 1)
    }, [activeIndex, activeSlide?.exists, jumpToIndex, postToStage, stageWindow])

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
        if (!isSlideAnchor(thread.anchor)) return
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
          logger.warn('patch slide static text failed', { artifactId, slideId, textPath, error: cause })
          if (hasErrorCode(cause, 'ftai-artifacts/conflict')) {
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
          setStageWindow(event.source as Window)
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
          if (data.direction === 'next') jumpToIndex(activeIndex + 1)
          else if (data.direction === 'prev') jumpToIndex(activeIndex - 1)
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
      activeIndex,
      applyWheelZoom,
      artifactId,
      handleInlineTextCommit,
      handleShortcut,
      jumpToIndex,
      layout.openComments,
      postToStage,
      setActiveCommentId,
      setPendingAnchor,
      version,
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
              disabled={!canPrev}
              onClick={stepPrev}
            />
            <span className="min-w-10 text-center text-xs tabular-nums text-muted-foreground">{counter}</span>
            <ToolbarButton
              label={t('toolbar.nextSlide')}
              icon={IconChevronRight}
              shortcut={SHORTCUT_LABELS.next}
              disabled={!canNext}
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
                        <div className="truncate px-1 pt-1 text-xs font-medium text-muted-foreground">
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
                          {/* 压在缩略图上，垫一层不透明底保证可读 */}
                          <span className="absolute bottom-1 left-1 rounded-full bg-background">
                            <Badge className="tabular-nums">{String(idx + 1)}</Badge>
                          </span>
                          {badge && badge.total > 0 && (
                            <span className="absolute top-1 right-1 rounded-full bg-background">
                              <CommentCountBadge total={badge.total} hasDraft={badge.hasDraft} />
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
              <CanvasPill placement="top">
                <CanvasPillHint icon={IconMessagePlus}>{t('comments.modeBanner')}</CanvasPillHint>
                <Button variant="ghost" size="xs" onClick={() => setCommentMode(false)}>
                  <IconX aria-hidden="true" />
                  <span>{t('comments.exitMode')}</span>
                </Button>
              </CanvasPill>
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

            {/* 全屏演示的浮动控制条，与缩放条同一胶囊 */}
            {isFullscreen && (
              <CanvasPill placement="bottom-end">
                <PresentButton label={t('toolbar.prevSlide')} disabled={!canPrev} onClick={stepPrev}>
                  <IconChevronLeft aria-hidden="true" />
                </PresentButton>
                <span className="min-w-10 text-center text-xs tabular-nums text-foreground">{counter}</span>
                <PresentButton label={t('toolbar.nextSlide')} disabled={!canNext} onClick={stepNext}>
                  <IconChevronRight aria-hidden="true" />
                </PresentButton>
                <PresentButton label={t('toolbar.exitFullscreen')} onClick={toggleFullscreen}>
                  <IconMinimize aria-hidden="true" />
                </PresentButton>
              </CanvasPill>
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
          <SpeakerNotes
            key={activeSlide?.id ?? ''}
            slide={activeSlide}
            version={version}
            artifactId={artifactId}
            bridge={bridge}
            logger={logger}
            messages={scope}
            reload={reload}
          />
        )}
      </div>
    )
  }
}

/**
 * 全屏演示控制条上的按钮：与顶栏同一档 28px 图标按钮，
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
      size="icon-sm"
      disabled={props.disabled}
      onClick={props.onClick}
      aria-label={props.label}
    >
      {props.children}
    </Button>
  )
}

/**
 * 底部演讲者备注：按页（key 为页 id）重建，草稿与保存状态只属于这一页。
 * 未聚焦时编辑框跟随快照；聚焦时记下原文，保存只写回这一页，原文被别处改过则按冲突处理，不覆盖别人的改动。
 */
function SpeakerNotes(props: {
  readonly slide: SlideItemInfo | undefined
  readonly version: number
  readonly artifactId: string
  readonly bridge: ArtifactsClientBridge
  readonly logger: AppLogger
  readonly messages: MessageScope
  readonly reload: () => Promise<void>
}) {
  const { slide, version, artifactId, bridge, logger, messages, reload } = props
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const [draft, setDraft] = useState(slide?.notes ?? '')
  const [focused, setFocused] = useState(false)
  const baseRef = useRef<string | null>(null)
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const savedTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (!focused) setDraft(slide?.notes ?? '')
  }, [slide?.notes, focused])

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current)
    }
  }, [])

  const commit = async () => {
    const base = baseRef.current
    if (!slide || base === null || draft.trim() === base.trim()) return
    // 备注在别处被改过（重读后快照变了）或这一页已被删时按冲突处理。
    // 写回时的版本号随重读前进，只防重读之后的并发写入，页级的冲突要在这里先挡住。
    if (!slide.exists || slide.notes !== base) {
      showNotice('error', t('edit.textConflict'))
      return
    }
    setState('saving')
    try {
      await bridge.patchSlideNotes(artifactId, version, slide.id, draft)
      // 还在编辑框里（Cmd+Enter 保存）时接着改，下一次以刚存的内容为原文；宿主存的是去掉首尾空白的备注，读回来也是
      baseRef.current = draft.trim()
      setState('saved')
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current)
      savedTimerRef.current = window.setTimeout(() => {
        setState('idle')
        savedTimerRef.current = null
      }, 1600)
    } catch (cause) {
      setState('idle')
      const conflict = hasErrorCode(cause, 'ftai-artifacts/conflict')
      logger.warn('patch speaker notes failed', { artifactId, slideId: slide.id, error: cause })
      showNotice('error', conflict ? t('edit.textConflict') : t('notes.saveFailed'))
      if (conflict) void reload()
    }
  }

  return (
    <div className={`flex shrink-0 flex-col border-t border-border-subtle bg-background ${MOTION.footer}`}>
      <PanelHeader title={t('notes.title')}>
        {state !== 'idle' && (
          <span className={`text-xs ${state === 'saved' ? 'text-success' : 'text-muted-foreground'}`}>
            {state === 'saving' ? t('notes.saving') : t('notes.saved')}
          </span>
        )}
      </PanelHeader>
      <div className="px-3 py-2">
        <Textarea
          rows={3}
          disabled={!slide?.exists}
          value={draft}
          placeholder={t('notes.placeholder')}
          onFocus={() => {
            // 没聚焦时编辑框一直跟着快照同步，聚焦这一刻的内容就是这一页的原文
            baseRef.current = slide?.notes ?? ''
            setFocused(true)
          }}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            setFocused(false)
            void commit()
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void commit()
            }
          }}
          className="max-h-32 resize-y"
        />
      </div>
    </div>
  )
}
