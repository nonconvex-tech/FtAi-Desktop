import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  Input,
  ScrollArea,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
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
  IconMinimize,
  IconNotes,
  IconPresentation,
  IconZoomIn,
  IconZoomOut,
} from '@tabler/icons-react'
import type { SlideAspect, SlideRuntimeDiagnostic, SlidesSnapshot } from '../types.ts'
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

    const rootRef = useRef<HTMLDivElement | null>(null)
    const stageWrapRef = useRef<HTMLDivElement | null>(null)
    const stageIframeRef = useRef<HTMLIFrameElement | null>(null)
    const stageReadyRef = useRef(false)
    const prevReadySlideCountRef = useRef(0)

    const aspect: SlideAspect = snapshot?.deck?.aspect ?? '16:9'
    const canvasW = aspect === '4:3' ? 1440 : 1920
    const canvasH = 1080
    const slides = snapshot?.slides ?? []
    const title = snapshot?.meta.title ?? tab.data.title ?? t('tabTitle')
    const version = snapshot?.meta.version ?? 1

    const activeIndex = useMemo(() => {
      if (!slides.length) return -1
      const idx = slides.findIndex((item) => item.id === activeSlideId)
      return idx >= 0 ? idx : 0
    }, [slides, activeSlideId])

    const activeSlide = activeIndex >= 0 ? slides[activeIndex] : undefined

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

    // 初始加载 & remote 连接就绪后自动拉取
    useEffect(() => {
      setLoading(true)
      setErrorKind(null)
      prevReadySlideCountRef.current = 0
      void loadSnapshot()
      return bridge.subscribeConnection(() => {
        if (bridge.isConnected()) void loadSnapshot()
      })
    }, [loadSnapshot])

    // 订阅流式局部热更新事件
    useEffect(() => {
      return bridge.subscribeEvents((event) => {
        if (event.kind === 'artifact/deleted' && event.artifactId === artifactId) {
          setErrorKind('not-found')
          return
        }
        if (
          (event.kind === 'artifact/updated' || event.kind === 'artifact/renamed' || event.kind === 'artifact/created')
          && event.artifact.id === artifactId
        ) {
          void loadSnapshot()
        }
      })
    }, [artifactId, loadSnapshot])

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
    }, [canvasW, canvasH, isFullscreen, sidebarOpen, notesOpen, loading, errorKind])

    // 全屏状态同步
    useEffect(() => {
      const onFsChange = () => {
        setIsFullscreen(document.fullscreenElement === rootRef.current)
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
          } else if (k === 'Escape' && isFullscreen) {
            void document.exitFullscreen?.()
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
      activeIndex,
      activeSlide?.id,
      activeSlide?.exists,
      aspect,
      isFullscreen,
      jumpToIndex,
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

    // 容器级键盘快捷键（未处于标题编辑态时生效）
    const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (editingTitle) return
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === ' ') {
        event.preventDefault()
        stepNext()
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault()
        stepPrev()
      } else if (event.key === 'f' || event.key === 'F') {
        event.preventDefault()
        toggleFullscreen()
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
                    onClick={() => setSidebarOpen((open) => !open)}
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

        {/* 中部：左侧缩略图轨 + 自适应舞台 */}
        <div className="flex min-h-0 flex-1">
          {!isFullscreen && sidebarOpen && (
            <div className="flex w-44 shrink-0 flex-col border-r border-border bg-muted/30">
              <ScrollArea className="min-h-0 flex-1">
                <div className="flex flex-col gap-2 p-2">
                  {slides.map((slide, idx) => {
                    const selected = idx === activeIndex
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
                          </div>
                        </button>
                      </div>
                    )
                  })}
                </div>
              </ScrollArea>
            </div>
          )}

          {/* 中间舞台区域（外层相对定位承载悬浮缩放条，内层支持放大后四向平移滚动且未放大时零滚动条居中） */}
          <div className="relative flex min-h-0 flex-1 overflow-hidden">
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

            {/* 侧边栏态悬浮缩放条：固定在舞台右下角，不挤占顶栏也不撑开滚动区域 */}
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
        </div>

        {/* 底部演讲者备注栏 */}
        {!isFullscreen && notesOpen && (
          <div className="flex max-h-40 shrink-0 flex-col border-t border-border bg-card">
            <div className="flex items-center justify-between border-b border-border/60 px-3 py-1.5">
              <span className="text-xs font-medium text-muted-foreground">{t('notes.title')}</span>
            </div>
            <ScrollArea className="min-h-0 flex-1">
              <div className="whitespace-pre-wrap px-3 py-2 text-xs leading-relaxed text-foreground">
                {activeSlide?.notes ? activeSlide.notes : (
                  <span className="text-muted-foreground">{t('notes.empty')}</span>
                )}
              </div>
            </ScrollArea>
          </div>
        )}
      </div>
    )
  }
}
