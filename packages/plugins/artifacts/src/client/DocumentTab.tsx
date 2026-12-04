import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Textarea, useMessages, useShellNotice, type AppLogger } from '@ftai/plugin-sdk/app'
import type { FeatureTab, MessageScope } from '@ftai/plugin-sdk/features'
import {
  IconBook,
  IconCode,
  IconCopy,
  IconDeviceFloppy,
  IconFileText,
  IconFileTypeDocx,
  IconFileTypePdf,
  IconMarkdown,
  IconMessageCircle,
} from '@tabler/icons-react'
import { exportArtifactPdf, saveArtifactFile } from '@ftai/plugin-sdk-internal/app'
import type { ArtifactCommentAnchor, ArtifactCommentThread, DocumentSnapshot, DocumentVisualSnapshot } from '../types.ts'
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
import { isEditableTarget, panelKey, zoomAction, type KeyInput } from './workspace/shortcuts.ts'
import { useArtifactPanelLayout } from './workspace/use-panel-layout.ts'
import { clampZoom, wheelZoom, ZOOM_STEP } from './workspace/zoom.ts'

const DOC_CHANNEL = 'ftai-doc'
/** 与 doc-themes.css 的 `--doc-surface` / `--doc-canvas-bg` 保持一致，用作 iframe 底色。 */
const DOC_FLOW_SURFACE_BG = '#ffffff'
const DOC_PAPER_CANVAS_BG = '#f1f5f9'

export function createDocumentTabComponent(deps: {
  readonly bridge: ArtifactsClientBridge
  readonly messages: MessageScope
  readonly logger: AppLogger
  readonly invalidate: () => void
}) {
  const { bridge, messages: scope, logger, invalidate } = deps

  return function DocumentTab({ tab }: { tab: FeatureTab<ArtifactTabData> }) {
    const { t, n, locale } = useMessages(scope)
    const currentLocale = locale()
    const { showNotice } = useShellNotice()
    const artifactId = tab.data.artifactId

    // 写回章节或块时按快照版本做乐观并发校验；写成功后先记下新版本，不等重读
    const snapshotVersionRef = useRef(1)
    const [activeSectionId, setActiveSectionId] = useState('')
    const { snapshot, loading, error, reload } = useArtifactSnapshot<DocumentSnapshot>({
      bridge,
      logger,
      artifactId,
      tabId: tab.id,
      read: (id) => bridge.readDocumentSnapshot(id),
      invalidate,
      onLoaded: (snap) => {
        snapshotVersionRef.current = snap.meta.version
        setActiveSectionId((prev) =>
          prev && snap.sections.some((s) => s.id === prev) ? prev : (snap.sections[0]?.id ?? ''),
        )
      },
    })

    const sections = snapshot?.sections ?? []
    const activeSection = useMemo(
      () => sections.find((s) => s.id === activeSectionId) ?? sections[0] ?? null,
      [sections, activeSectionId],
    )
    const title = snapshot?.meta.title ?? tab.data.title ?? t('doc.tabTitle')
    const paper = snapshot?.doc?.paper ?? 'a4'

    const layout = useArtifactPanelLayout(!loading && !error)
    const [viewMode, setViewMode] = useState<'flow' | 'paper'>('flow')
    const [editMode, setEditMode] = useState<'read' | 'source'>('read')
    const [zoom, setZoom] = useState(1)

    // Markdown 源码编辑器
    const [sourceDraft, setSourceDraft] = useState('')
    // 草稿从哪一章、哪份原文改起（没改动时为空）。保存只写回这一章：章节随批注跳转、被删后的回退或重读换掉时，草稿不会跟着挂到别的章节上
    const [sourceBase, setSourceBase] = useState<{ sectionId: string; markdown: string } | null>(null)
    const sourceDirty = sourceBase !== null
    const [sourceSaving, setSourceSaving] = useState(false)

    const iframeRef = useRef<HTMLIFrameElement>(null)
    const iframeReadyRef = useRef(false)
    // 读到哪一节（阅读区滚动时由沙箱页回报）目录就跟到哪一节
    const activeOutlineRef = useRef<HTMLButtonElement | null>(null)
    useRevealActive(activeOutlineRef, activeSection?.id ?? null, layout.sidebarOpen)

    const visualResolversRef = useRef(
      new Map<string, (visuals: Record<string, DocumentVisualSnapshot>) => void>(),
    )

    const formatDispatch = useCallback(
      (threads: readonly ArtifactCommentThread[]) =>
        formatCommentsForChatDispatch({
          artifactId,
          artifactTitle: title,
          artifactType: 'document',
          sections,
          threads,
          isZh: currentLocale.startsWith('zh'),
        }),
      [artifactId, currentLocale, sections, title],
    )
    const review = useArtifactComments({
      bridge,
      logger,
      messages: scope,
      artifactId,
      fallbackSessionId: snapshot?.meta.sessionId,
      format: formatDispatch,
    })
    const { comments, pendingAnchor, setPendingAnchor, setActiveCommentId } = review
    const unresolvedBySection = useMemo(
      () =>
        countUnresolvedBy(comments, (anchor) =>
          anchor.kind === 'text-quote' || anchor.kind === 'section' ? anchor.sectionId : null,
        ),
      [comments],
    )

    const reading = editMode === 'read'
    const zoomIn = useCallback(() => setZoom((z) => clampZoom(z + ZOOM_STEP)), [])
    const zoomOut = useCallback(() => setZoom((z) => clampZoom(z - ZOOM_STEP)), [])
    const resetZoom = useCallback(() => setZoom(1), [])

    /**
     * 面板与阅读区共用的快捷键（阅读区 iframe 里的按键经消息转来）：缩放（仅阅读态）与 Esc。返回是否处理。
     * Esc 由近及远逐层退出：待写的批注 → 浮层侧栏 → 批注抽屉。
     */
    const handleShortcut = useCallback(
      (input: KeyInput): boolean => {
        const key = panelKey(input)
        if (key === null) return false
        if (key === 'Escape') {
          if (pendingAnchor) setPendingAnchor(null)
          else if (layout.sidebarOverlay && layout.sidebarOpen) layout.closeSidebar()
          else if (layout.commentsOpen) layout.closeComments()
          else return false
          return true
        }
        const action = reading ? zoomAction(key) : null
        if (action === 'in') zoomIn()
        else if (action === 'out') zoomOut()
        else if (action === 'reset') resetZoom()
        else return false
        return true
      },
      [
        layout.closeComments,
        layout.closeSidebar,
        layout.commentsOpen,
        layout.sidebarOpen,
        layout.sidebarOverlay,
        pendingAnchor,
        reading,
        resetZoom,
        setPendingAnchor,
        zoomIn,
        zoomOut,
      ],
    )

    const viewerUrl = useMemo(() => {
      if (!artifactId) return ''
      const query = new URLSearchParams({ hostOrigin: currentHostOrigin() })
      return `${artifactOrigin(artifactId)}/_stage/doc-view.html?${query.toString()}`
    }, [artifactId])

    const postToViewer = useCallback(
      (payload: Record<string, unknown>) => {
        const win = iframeRef.current?.contentWindow
        if (!win) return
        try {
          win.postMessage({ channel: DOC_CHANNEL, ...payload }, artifactOrigin(artifactId))
        } catch {
          // 忽略沙箱 iframe 尚未就绪或已卸载
        }
      },
      [artifactId],
    )

    // 切换章节或刷新快照时同步源码编辑器内容（不覆盖用户未保存的草稿）
    useEffect(() => {
      if (!sourceDirty && activeSection) setSourceDraft(activeSection.markdown)
    }, [activeSection?.id, activeSection?.markdown, sourceDirty])

    // 切离阅读态时重置 iframe 就绪标记，切回阅读态重新挂载后由 ready 重新同步
    useEffect(() => {
      if (editMode !== 'read') iframeReadyRef.current = false
    }, [editMode])

    // 文档版本递增时通知阅读态 iframe 原地刷新（不强依赖 ready 标记，避免空态首载错过后续增量写入）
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
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [snapshot?.meta.version, snapshot?.hasDocCss, editMode])

    useEffect(() => {
      if (editMode !== 'read' || !iframeReadyRef.current) return
      postToViewer({ type: 'set-view', viewMode, zoom, locale: currentLocale })
    }, [viewMode, zoom, currentLocale, editMode, postToViewer])

    useEffect(() => {
      if (editMode !== 'read' || !iframeReadyRef.current) return
      postToViewer({ type: 'sync-comments', comments })
    }, [comments, editMode, postToViewer])

    const patchBlock = useCallback(
      async (sectionId: string, startLine: number, endLine: number, newMarkdown: string, expectedSlice?: string) => {
        try {
          const res = await bridge.patchDocumentBlock(
            artifactId,
            snapshotVersionRef.current,
            sectionId,
            startLine,
            endLine,
            newMarkdown,
            expectedSlice,
          )
          snapshotVersionRef.current = res.meta.version
          showNotice('success', t('edit.textSaved'))
        } catch (cause) {
          const code = (cause as { code?: string }).code
          logger.warn('patch document block failed', { artifactId, error: cause })
          showNotice('error', code === 'ftai-artifacts/conflict' ? t('edit.textConflict') : t('edit.textFailed'))
        }
        await reload()
      },
      [artifactId, reload, showNotice, t],
    )

    // 沙箱 iframe 发回的划词批注、块级编辑、点击批注、滚动章节与图表截图（校验来源与宿主源）
    useEffect(() => {
      const expectedOrigin = artifactOrigin(artifactId)
      const handleMessage = (event: MessageEvent) => {
        if (event.origin !== expectedOrigin) return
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
          layout.openComments()
          return
        }
        if (data.type === 'comment-click' && typeof data.commentId === 'string') {
          setActiveCommentId(data.commentId)
          layout.openComments()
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
          const deltaY = data.deltaY
          setZoom((z) => wheelZoom(z, deltaY))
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
          void patchBlock(
            data.sectionId,
            data.startLine,
            data.endLine,
            data.newMarkdown,
            typeof data.expectedSlice === 'string' ? data.expectedSlice : undefined,
          )
        }
      }
      window.addEventListener('message', handleMessage)
      return () => window.removeEventListener('message', handleMessage)
    }, [
      artifactId,
      comments,
      currentLocale,
      handleShortcut,
      layout.openComments,
      patchBlock,
      postToViewer,
      sections.length,
      setActiveCommentId,
      setPendingAnchor,
      snapshot?.hasDocCss,
      viewMode,
      zoom,
    ])

    // 导出 Word 前向阅读态 iframe 抓取 ECharts/Mermaid 高清截图（源码模式或超时时回退空表）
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

    /** 保存源码草稿，返回是否已保存。 */
    const handleSaveSource = useCallback(async () => {
      if (!sourceBase || sourceSaving) return false
      // 改起的那一章已被删掉或别处改过（重读后快照里的原文变了）时按冲突处理：不写进别的章节，也不覆盖别人的改动。
      // 写回时的版本号随重读前进，只防重读之后的并发写入，章节级的冲突要在这里先挡住。
      const section = sections.find((s) => s.id === sourceBase.sectionId)
      if (!section || section.markdown !== sourceBase.markdown) {
        showNotice('error', t('edit.textConflict'))
        return false
      }
      setSourceSaving(true)
      try {
        const res = await bridge.writeDocumentSection(
          artifactId,
          snapshotVersionRef.current,
          sourceBase.sectionId,
          sourceDraft,
        )
        snapshotVersionRef.current = res.meta.version
        setSourceBase(null)
        showNotice('success', t('doc.sourceSaved'))
        await reload()
        return true
      } catch (cause) {
        const code = (cause as { code?: string }).code
        logger.warn('save document section failed', { artifactId, error: cause })
        showNotice('error', code === 'ftai-artifacts/conflict' ? t('edit.textConflict') : t('edit.textFailed'))
        return false
      } finally {
        setSourceSaving(false)
      }
    }, [artifactId, reload, sections, showNotice, sourceBase, sourceDraft, sourceSaving, t])

    const toggleSourceMode = useCallback(() => {
      if (editMode === 'source' && sourceDirty) {
        void handleSaveSource().then(() => setEditMode('read'))
        return
      }
      if (activeSection) setSourceDraft(activeSection.markdown)
      setSourceBase(null)
      setEditMode((mode) => (mode === 'read' ? 'source' : 'read'))
    }, [activeSection, editMode, handleSaveSource, sourceDirty])

    /** 源码模式下换章节：有草稿时先保存，保存成功才换，免得草稿留在编辑框里、挂到别的章节名下。 */
    const switchSourceSection = useCallback(
      (sectionId: string) => {
        if (!sourceDirty) setActiveSectionId(sectionId)
        else
          void handleSaveSource().then((saved) => {
            if (saved) setActiveSectionId(sectionId)
          })
      },
      [handleSaveSource, sourceDirty],
    )

    const handleSelectComment = useCallback(
      (thread: ArtifactCommentThread) => {
        setActiveCommentId(thread.id)
        if (thread.anchor.kind !== 'text-quote' && thread.anchor.kind !== 'section') return
        if (editMode === 'source') {
          switchSourceSection(thread.anchor.sectionId)
          return
        }
        setActiveSectionId(thread.anchor.sectionId)
        postToViewer({ type: 'focus-comment', commentId: thread.id, sectionId: thread.anchor.sectionId })
      },
      [editMode, postToViewer, setActiveCommentId, switchSourceSection],
    )

    const handleAddSectionComment = useCallback(() => {
      if (!activeSection) return
      setPendingAnchor({
        kind: 'section',
        sectionId: activeSection.id,
        ...(activeSection.title ? { heading: activeSection.title } : {}),
      })
      layout.openComments()
    }, [activeSection, layout.openComments, setPendingAnchor])

    const handleJumpToHeading = useCallback(
      (sectionId: string, headingId?: string) => {
        if (layout.sidebarOverlay) layout.closeSidebar()
        if (editMode === 'source') {
          switchSourceSection(sectionId)
          return
        }
        setActiveSectionId(sectionId)
        postToViewer({ type: 'scroll-to-heading', sectionId, ...(headingId ? { headingId } : {}) })
      },
      [editMode, layout.closeSidebar, layout.sidebarOverlay, postToViewer, switchSourceSection],
    )

    const exportItems = useMemo((): ExportMenuItem[] => {
      const exportMarkdown = () => bridge.exportDocumentMarkdown(artifactId)
      return [
        {
          key: 'copy-md',
          icon: IconCopy,
          label: t('doc.copyMd'),
          successMessage: t('doc.copyMdSuccess'),
          failureMessage: t('doc.copyMdFailed'),
          run: async () => {
            const exported = await exportMarkdown()
            await navigator.clipboard.writeText(exported.markdown)
          },
        },
        {
          key: 'pdf',
          icon: IconFileTypePdf,
          label: t('export.pdf'),
          successMessage: t('export.pdfSuccess'),
          run: () => exportArtifactPdf({ artifactId, title, type: 'document', paper }),
        },
        {
          key: 'docx',
          icon: IconFileTypeDocx,
          label: t('export.docx'),
          successMessage: t('export.docxSuccess'),
          run: async () => {
            const visuals = await captureVisuals().catch(() => ({}))
            const exported = await bridge.exportDocumentDocx(artifactId, visuals)
            return saveArtifactFile({
              title: exported.title,
              extension: 'docx',
              filterName: 'Word Document',
              encoding: 'base64',
              content: exported.base64,
            })
          },
        },
        {
          key: 'md',
          icon: IconMarkdown,
          label: t('export.markdown'),
          successMessage: t('export.mdSuccess'),
          run: async () => {
            const exported = await exportMarkdown()
            return saveArtifactFile({
              title: exported.title,
              extension: 'md',
              filterName: 'Markdown',
              encoding: 'utf8',
              content: exported.markdown,
            })
          },
        },
      ]
    }, [artifactId, captureVisuals, paper, t, title])

    if (loading) return <ArtifactStatus kind="progress" message={t('doc.loading')} />
    if (error) {
      return (
        <ArtifactStatus
          kind={error}
          message={error === 'not-found' ? t('doc.notFound') : t('doc.loadFailed')}
          retry={{ label: t('stage.retry'), onRetry: () => void reload() }}
        />
      )
    }

    return (
      <div
        ref={layout.rootRef}
        onKeyDown={(event) => {
          // 菜单等经 portal 渲染的浮层里的按键也沿 React 树冒泡到这里，由它们自己处理（如 Esc 关菜单）
          if (!event.currentTarget.contains(event.target as Node)) return
          if (isEditableTarget(event.target)) return
          if (handleShortcut(event)) event.preventDefault()
        }}
        className={`flex h-full min-h-0 flex-col bg-background ${MOTION.fade}`}
      >
        <ArtifactToolbar
          sidebarLabel={t('doc.toggleToc')}
          sidebarOpen={layout.sidebarOpen}
          onToggleSidebar={layout.toggleSidebar}
          title={title}
          renameHint={t('toolbar.renameHint')}
          renamePlaceholder={t('doc.renamePlaceholder')}
          onRename={handleRename}
          meta={
            !layout.compact && snapshot && snapshot.totalWordCount > 0
              ? t('doc.wordCount', { count: n(snapshot.totalWordCount) })
              : undefined
          }
        >
          {reading && (
            <div
              role="radiogroup"
              aria-label={t('doc.viewMode')}
              className="settings-segmented mr-1 shrink-0"
              style={{ width: 'auto', padding: 2 }}
            >
              {(['flow', 'paper'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={viewMode === mode}
                  onClick={() => setViewMode(mode)}
                  className={`settings-segmented-item soft-ring focus-visible:soft-ring-active px-2.5 ${
                    viewMode === mode ? 'is-selected' : ''
                  }`}
                  // 设置页分段控件的类是非分层样式，高度与字号要内联覆盖：轨道连内边距 28px，与顶栏控件同高
                  style={{ height: 24, fontSize: '0.75rem' }}
                >
                  {mode === 'flow' ? t('doc.viewFlow') : t('doc.viewPaper')}
                </button>
              ))}
            </div>
          )}
          {/* 阅读与源码是两种模式：按钮显示要切到的那一边 */}
          <ToolbarButton
            label={reading ? t('doc.editSource') : t('doc.backToRead')}
            icon={reading ? IconCode : IconBook}
            text={layout.compact ? undefined : reading ? t('doc.editSourceShort') : t('doc.backToReadShort')}
            disabled={sections.length === 0}
            onClick={toggleSourceMode}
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
          <ToolbarButton
            label={t('toolbar.commentsDrawer')}
            icon={IconMessageCircle}
            expanded={layout.commentsOpen}
            count={review.unresolvedCount}
            onClick={layout.toggleComments}
          />
          <ExportMenu
            items={exportItems}
            disabled={sections.length === 0}
            compact={layout.compact}
            messages={scope}
            logger={logger}
            artifactId={artifactId}
          />
        </ArtifactToolbar>

        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {layout.sidebarOpen && (
            <ArtifactSidebar
              title={t('doc.outlineTitle')}
              count={t('summary.sectionCount', { count: n(sections.length) })}
              overlay={layout.sidebarOverlay}
              dismissLabel={t('doc.toggleToc')}
              onDismiss={layout.closeSidebar}
            >
              <nav className="flex flex-col gap-0.5 p-2">
                {sections.length === 0 ? (
                  <div className="py-6">
                    <ArtifactStatus kind="progress" message={t('doc.building')} />
                  </div>
                ) : (
                  sections.map((section) => {
                    const isActive = section.id === activeSection?.id
                    const badge = unresolvedBySection.get(section.id)
                    return (
                      <div key={section.id} className="flex flex-col">
                        <button
                          ref={isActive ? activeOutlineRef : undefined}
                          type="button"
                          aria-current={isActive ? 'true' : undefined}
                          onClick={() => handleJumpToHeading(section.id)}
                          className={`flex items-center justify-between gap-1.5 rounded-md px-2 py-1.5 text-left text-xs ${
                            isActive ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <IconFileText className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
                            <span className="truncate">{section.title}</span>
                          </span>
                          {badge && badge.total > 0 && <CommentCountBadge total={badge.total} hasDraft={badge.hasDraft} />}
                        </button>
                        {section.headings.length > 1 && (
                          <div className="ml-4 flex flex-col border-l border-border-subtle pl-2">
                            {section.headings.slice(1).map((heading) => (
                              <button
                                key={heading.id}
                                type="button"
                                onClick={() => handleJumpToHeading(section.id, heading.id)}
                                className={`truncate rounded-md px-1.5 py-1 text-left text-2xs text-muted-foreground hover:bg-muted hover:text-foreground ${
                                  heading.level >= 3 ? 'pl-3' : ''
                                }`}
                              >
                                {heading.text}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })
                )}
              </nav>
            </ArtifactSidebar>
          )}

          <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {reading ? (
              <>
                <iframe
                  ref={iframeRef}
                  src={viewerUrl}
                  title={title}
                  sandbox="allow-scripts allow-same-origin"
                  className="h-full w-full flex-1 border-0"
                  // 底色与沙箱页画布一致（流式白纸 / 分页灰底）：拖动面板时跨进程子帧晚一帧重绘，露出的也是同色而不是白边
                  style={{ backgroundColor: viewMode === 'paper' ? DOC_PAPER_CANVAS_BG : DOC_FLOW_SURFACE_BG }}
                />
                <ZoomControl
                  zoom={zoom}
                  onZoomIn={zoomIn}
                  onZoomOut={zoomOut}
                  onReset={resetZoom}
                  labels={{ zoomIn: t('toolbar.zoomIn'), zoomOut: t('toolbar.zoomOut'), reset: t('doc.zoomReset') }}
                />
              </>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      project/sections/{sourceBase?.sectionId ?? activeSection?.id ?? 'body'}.md
                    </span>
                    {sourceDirty && (
                      <span className="rounded-full bg-warning/15 px-1.5 py-0.5 text-3xs font-medium text-warning">
                        {t('doc.unsaved')}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="ghost"
                      size="3xs"
                      disabled={!sourceDirty || sourceSaving}
                      onClick={() => {
                        if (activeSection) setSourceDraft(activeSection.markdown)
                        setSourceBase(null)
                      }}
                    >
                      {t('comments.cancel')}
                    </Button>
                    <Button
                      variant="default"
                      size="3xs"
                      disabled={!sourceDirty || sourceSaving}
                      onClick={() => void handleSaveSource()}
                    >
                      <IconDeviceFloppy aria-hidden="true" />
                      <span>{sourceSaving ? t('notes.saving') : t('comments.save')}</span>
                    </Button>
                  </div>
                </div>
                <div className="flex min-h-0 flex-1 p-3">
                  <Textarea
                    value={sourceDraft}
                    onChange={(event) => {
                      setSourceDraft(event.target.value)
                      // 第一次改动时记下改起的章节与原文；编辑框此前一直跟着这一章同步，内容就是这份原文
                      if (activeSection)
                        setSourceBase((base) => base ?? { sectionId: activeSection.id, markdown: activeSection.markdown })
                    }}
                    onKeyDown={(event) => {
                      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                        event.preventDefault()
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

          {layout.commentsOpen && (
            <CommentsPanel
              messages={scope}
              mode="document"
              sections={sections}
              activeSectionId={activeSection?.id ?? ''}
              comments={comments}
              activeCommentId={review.activeCommentId}
              pendingAnchor={pendingAnchor}
              dispatching={review.dispatching}
              onClose={layout.closeComments}
              onAddSlideComment={handleAddSectionComment}
              onCancelPending={() => setPendingAnchor(null)}
              onSelectComment={handleSelectComment}
              {...review.panelHandlers}
            />
          )}
        </div>
      </div>
    )
  }
}
