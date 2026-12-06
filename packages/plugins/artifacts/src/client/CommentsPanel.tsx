import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  ScrollArea,
  Textarea,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useMessages,
} from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconEdit,
  IconMessageCirclePlus,
  IconPin,
  IconRefresh,
  IconSend,
  IconSquare,
  IconTrash,
  IconX,
} from '@tabler/icons-react'
import type {
  ArtifactCommentAnchor,
  ArtifactCommentThread,
  DocumentSectionInfo,
  SlideItemInfo,
} from '../types.ts'
import { MOTION } from './workspace/motion.ts'
import { useRevealActive } from './workspace/reveal.ts'
import { PanelHeader } from './workspace/shell.tsx'

export type CommentStatusFilter = 'unresolved' | 'resolved' | 'all'
export type CommentScopeFilter = 'current' | 'all'

export interface CommentsPanelProps {
  readonly messages: MessageScope
  readonly mode?: 'slides' | 'document'
  readonly slides?: readonly SlideItemInfo[]
  readonly activeSlideId?: string
  readonly sections?: readonly DocumentSectionInfo[]
  readonly activeSectionId?: string
  readonly comments: readonly ArtifactCommentThread[]
  readonly activeCommentId: string | null
  readonly pendingAnchor: ArtifactCommentAnchor | null
  readonly dispatching: boolean
  readonly onClose: () => void
  readonly onAddSlideComment: () => void
  readonly onCancelPending: () => void
  // 各操作返回是否成功：失败时保留输入框里已写的内容
  readonly onCreateComment: (anchor: ArtifactCommentAnchor, body: string, sendNow: boolean) => Promise<boolean>
  readonly onSendAllDrafts: () => Promise<boolean>
  readonly onSendSingleDraft: (commentId: string) => Promise<boolean>
  readonly onUpdateDraft: (commentId: string, body: string) => Promise<boolean>
  readonly onReplyComment: (commentId: string, body: string, sendToAi: boolean) => Promise<boolean>
  readonly onSetStatus: (commentId: string, status: 'open' | 'resolved') => Promise<boolean>
  readonly onDeleteComment: (commentId: string) => Promise<boolean>
  readonly onSelectComment: (thread: ArtifactCommentThread) => void
}

function anchorTargetId(anchor: ArtifactCommentAnchor): string {
  return anchor.kind === 'text-quote' || anchor.kind === 'section' ? anchor.sectionId : anchor.slideId
}

function anchorLabel(
  anchor: ArtifactCommentAnchor,
  slides: readonly SlideItemInfo[],
  sections: readonly DocumentSectionInfo[],
  t: MessageScope['t'],
): { readonly slideLabel: string; readonly kindLabel: string; readonly detail?: string } {
  if (anchor.kind === 'text-quote') {
    const found = sections.find((item) => item.id === anchor.sectionId)
    const sectionLabel = found?.title || anchor.sectionId
    return {
      slideLabel: sectionLabel,
      kindLabel: t('comments.anchorQuote'),
      detail: `“${anchor.exact}”`,
    }
  }
  if (anchor.kind === 'section') {
    const found = sections.find((item) => item.id === anchor.sectionId)
    const sectionLabel = anchor.heading || found?.title || anchor.sectionId
    return {
      slideLabel: sectionLabel,
      kindLabel: t('comments.anchorSection'),
    }
  }
  const idx = slides.findIndex((item) => item.id === anchor.slideId)
  const slideLabel = idx >= 0 ? t('comments.slideIndex', { index: idx + 1 }) : anchor.slideId
  if (anchor.kind === 'slide') {
    return { slideLabel, kindLabel: t('comments.anchorSlide') }
  }
  if (anchor.kind === 'point') {
    const detail = anchor.element?.excerpt
      ? `<${anchor.element.tag}> ${anchor.element.excerpt}`
      : anchor.element?.tag
        ? `<${anchor.element.tag}>`
        : undefined
    return {
      slideLabel,
      kindLabel: t('comments.anchorPoint'),
      ...(detail ? { detail } : {}),
    }
  }
  const first = anchor.elements?.find((el) => el.excerpt)?.excerpt
  return {
    slideLabel,
    kindLabel: t('comments.anchorArea'),
    ...(first ? { detail: first } : {}),
  }
}

export function CommentsPanel(props: CommentsPanelProps) {
  const {
    messages: scope,
    mode = 'slides',
    slides = [],
    activeSlideId = '',
    sections = [],
    activeSectionId = '',
    comments,
    activeCommentId,
    pendingAnchor,
    dispatching,
    onClose,
    onAddSlideComment,
    onCancelPending,
    onCreateComment,
    onSendAllDrafts,
    onSendSingleDraft,
    onUpdateDraft,
    onReplyComment,
    onSetStatus,
    onDeleteComment,
    onSelectComment,
  } = props
  const { t } = useMessages(scope)
  const isDoc = mode === 'document'
  const activeTargetId = isDoc ? activeSectionId : activeSlideId

  const [statusFilter, setStatusFilter] = useState<CommentStatusFilter>('unresolved')
  const [scopeFilter, setScopeFilter] = useState<CommentScopeFilter>('all')
  const [newBody, setNewBody] = useState('')
  const [submittingNew, setSubmittingNew] = useState(false)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingBody, setEditingBody] = useState('')

  const [replyingId, setReplyingId] = useState<string | null>(null)
  const [replyBody, setReplyBody] = useState('')
  const [expandedResolved, setExpandedResolved] = useState<ReadonlySet<string>>(() => new Set())
  // 在画布上点批注或在列表里选中时，把那一条滚进可见区；筛选切换后同一条可能换了位置，一并重算
  const activeCardRef = useRef<HTMLDivElement | null>(null)
  useRevealActive(activeCardRef, activeCommentId ? `${activeCommentId}|${statusFilter}|${scopeFilter}` : null, true)

  // 当用户点选新锚点时清空上一次输入框草稿
  useEffect(() => {
    if (pendingAnchor) {
      setNewBody('')
    }
  }, [pendingAnchor])

  // 若点击画布中某条已解决图钉，自动展开并切到可见筛选
  useEffect(() => {
    if (!activeCommentId) return
    const target = comments.find((item) => item.id === activeCommentId)
    if (!target) return
    if (target.status === 'resolved') {
      if (statusFilter === 'unresolved') setStatusFilter('all')
      setExpandedResolved((prev) => {
        if (prev.has(target.id)) return prev
        const next = new Set(prev)
        next.add(target.id)
        return next
      })
    }
  }, [activeCommentId, comments, statusFilter])

  const draftComments = useMemo(() => comments.filter((c) => c.status === 'draft'), [comments])
  const unresolvedCount = useMemo(() => comments.filter((c) => c.status !== 'resolved').length, [comments])
  const resolvedCount = useMemo(() => comments.filter((c) => c.status === 'resolved').length, [comments])

  const filtered = useMemo(() => {
    return comments.filter((item) => {
      if (scopeFilter === 'current' && activeTargetId && anchorTargetId(item.anchor) !== activeTargetId) {
        return false
      }
      if (statusFilter === 'unresolved') return item.status !== 'resolved'
      if (statusFilter === 'resolved') return item.status === 'resolved'
      return true
    })
  }, [comments, scopeFilter, activeTargetId, statusFilter])

  const handleSubmitNew = async (sendNow: boolean) => {
    if (!pendingAnchor || !newBody.trim() || submittingNew) return
    setSubmittingNew(true)
    try {
      if (await onCreateComment(pendingAnchor, newBody.trim(), sendNow)) setNewBody('')
    } finally {
      setSubmittingNew(false)
    }
  }

  const handleSaveEdit = async (commentId: string) => {
    const trimmed = editingBody.trim()
    if (!trimmed) return
    if (!(await onUpdateDraft(commentId, trimmed))) return
    setEditingId(null)
    setEditingBody('')
  }

  const handleSubmitReply = async (commentId: string, sendToAi: boolean) => {
    const trimmed = replyBody.trim()
    if (!trimmed) return
    if (!(await onReplyComment(commentId, trimmed, sendToAi))) return
    setReplyingId(null)
    setReplyBody('')
  }

  const toggleResolvedExpand = (id: string) => {
    setExpandedResolved((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const pendingMeta = pendingAnchor ? anchorLabel(pendingAnchor, slides, sections, t) : null

  return (
    <div className={`flex w-72 shrink-0 flex-col border-l border-border-subtle bg-background ${MOTION.drawer}`}>
      {/* 抽屉头：与左侧栏同一标题行 */}
      <PanelHeader title={t('comments.title')} count={String(comments.length)}>
        <Button variant="ghost" size="3xs" disabled={!activeTargetId} onClick={onAddSlideComment}>
          <IconMessageCirclePlus aria-hidden="true" />
          <span>{isDoc ? t('comments.addSectionComment') : t('comments.addSlideComment')}</span>
        </Button>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-2xs" onClick={onClose} aria-label={t('comments.close')}>
              <IconX aria-hidden="true" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t('comments.close')}</TooltipContent>
        </Tooltip>
      </PanelHeader>

      {/* 批量派发待发批注横幅 */}
      {draftComments.length > 0 && (
        <div className="shrink-0 border-b border-border-subtle bg-muted/40 px-3 py-2">
          <Button
            variant="default"
            size="xs"
            disabled={dispatching}
            onClick={() => void onSendAllDrafts()}
            className="w-full gap-1.5"
          >
            <IconSend className="size-3.5" aria-hidden="true" />
            <span>
              {dispatching
                ? t('comments.sending')
                : t('comments.sendAllDrafts', { count: draftComments.length })}
            </span>
          </Button>
        </div>
      )}

      {/* 双维筛选条 */}
      <div className="flex shrink-0 items-center justify-between gap-1 border-b border-border-subtle px-2.5 py-1.5">
        <div className="flex items-center gap-0.5 rounded-md bg-muted/60 p-0.5">
          {(
            [
              ['unresolved', `${t('comments.filterUnresolved')} ${String(unresolvedCount)}`],
              ['resolved', `${t('comments.filterResolved')} ${String(resolvedCount)}`],
              ['all', t('comments.filterAll')],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setStatusFilter(key)}
              className={`rounded px-1.5 py-0.5 text-2xs ${
                statusFilter === key
                  ? 'bg-background font-medium text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-0.5 rounded-md bg-muted/60 p-0.5">
          {(
            [
              ['current', isDoc ? t('comments.scopeCurrentSection') : t('comments.scopeCurrent')],
              ['all', isDoc ? t('comments.scopeAllSections') : t('comments.scopeAll')],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setScopeFilter(key)}
              className={`rounded px-1.5 py-0.5 text-2xs ${
                scopeFilter === key
                  ? 'bg-background font-medium text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* 列表与新建表单 */}
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-2 p-2.5">
          {/* 新建批注表单 */}
          {pendingAnchor && pendingMeta && (
            <div className="flex flex-col gap-2 rounded-md border border-primary/50 bg-background p-2.5 shadow-xs">
              <div className="flex items-center justify-between gap-1.5 text-2xs">
                <span className="inline-flex items-center gap-1 font-medium text-primary">
                  {pendingAnchor.kind === 'point' ? (
                    <IconPin className="size-3" aria-hidden="true" />
                  ) : pendingAnchor.kind === 'area' ? (
                    <IconSquare className="size-3" aria-hidden="true" />
                  ) : (
                    <IconMessageCirclePlus className="size-3" aria-hidden="true" />
                  )}
                  <span>
                    {pendingMeta.slideLabel} · {pendingMeta.kindLabel}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={onCancelPending}
                  className="text-muted-foreground hover:text-foreground"
                  aria-label={t('comments.cancel')}
                >
                  <IconX className="size-3.5" aria-hidden="true" />
                </button>
              </div>
              {pendingMeta.detail && (
                <div className="truncate rounded bg-muted/60 px-2 py-1 text-2xs text-muted-foreground">
                  {pendingMeta.detail}
                </div>
              )}
              <Textarea
                autoFocus
                rows={3}
                value={newBody}
                onChange={(e) => setNewBody(e.target.value)}
                placeholder={t('comments.newPlaceholder')}
                className="min-h-16 resize-none text-xs"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    onCancelPending()
                  } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault()
                    void handleSubmitNew(false)
                  }
                }}
              />
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  variant="ghost"
                  size="2xs"
                  disabled={submittingNew}
                  onClick={onCancelPending}
                >
                  {t('comments.cancel')}
                </Button>
                <Button
                  variant="outline"
                  size="2xs"
                  disabled={submittingNew || !newBody.trim()}
                  onClick={() => void handleSubmitNew(false)}
                >
                  {t('comments.saveDraft')}
                </Button>
                <Button
                  variant="default"
                  size="2xs"
                  disabled={submittingNew || dispatching || !newBody.trim()}
                  onClick={() => void handleSubmitNew(true)}
                  className="gap-1"
                >
                  <IconSend className="size-3" aria-hidden="true" />
                  <span>{t('comments.sendNow')}</span>
                </Button>
              </div>
            </div>
          )}

          {/* 空态 */}
          {filtered.length === 0 && !pendingAnchor && (
            <div className="px-2 py-8 text-center text-xs leading-relaxed text-muted-foreground">
              {comments.length === 0
                ? isDoc
                  ? t('comments.emptyDoc')
                  : t('comments.empty')
                : t('comments.emptyFiltered')}
            </div>
          )}

          {/* 线程卡片列表 */}
          {filtered.map((thread) => {
            const meta = anchorLabel(thread.anchor, slides, sections, t)
            const isActive = thread.id === activeCommentId
            const isResolved = thread.status === 'resolved'
            const isCollapsed = isResolved && !expandedResolved.has(thread.id)
            const isEditing = editingId === thread.id
            const isReplying = replyingId === thread.id

            const statusBadgeClass =
              thread.status === 'draft'
                ? 'bg-warning/15 text-warning'
                : thread.status === 'open'
                  ? 'bg-primary/15 text-primary'
                  : 'bg-success/15 text-success'
            const statusText =
              thread.status === 'draft'
                ? t('comments.statusDraft')
                : thread.status === 'open'
                  ? t('comments.statusOpen')
                  : t('comments.statusResolved')

            return (
              <div
                key={thread.id}
                ref={isActive ? activeCardRef : undefined}
                className={`flex flex-col gap-1.5 rounded-md border p-2.5 ${
                  isActive ? 'border-primary bg-background shadow-xs' : 'border-border/80 bg-background/70 hover:border-border'
                }`}
              >
                {/* 线程头：点击定位跳转 */}
                <div className="flex items-start justify-between gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      onSelectComment(thread)
                      if (isResolved && isCollapsed) toggleResolvedExpand(thread.id)
                    }}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    {isResolved && (
                      <span className="shrink-0 text-muted-foreground">
                        {isCollapsed ? (
                          <IconChevronRight className="size-3.5" aria-hidden="true" />
                        ) : (
                          <IconChevronDown className="size-3.5" aria-hidden="true" />
                        )}
                      </span>
                    )}
                    <span className="shrink-0 text-xs font-semibold tabular-nums text-foreground">
                      #{String(thread.number)}
                    </span>
                    <span className={`shrink-0 rounded px-1.5 py-0.5 text-3xs font-medium ${statusBadgeClass}`}>
                      {statusText}
                    </span>
                    <span className="truncate text-2xs text-muted-foreground">
                      {meta.slideLabel} · {meta.kindLabel}
                    </span>
                  </button>

                  {isResolved && (
                    <button
                      type="button"
                      onClick={() => toggleResolvedExpand(thread.id)}
                      className="shrink-0 text-2xs text-muted-foreground hover:text-foreground"
                      aria-label={t('comments.filterResolved')}
                    >
                      {isCollapsed ? '+' : '−'}
                    </button>
                  )}
                </div>

                {/* 折叠态已解决摘要 */}
                {isCollapsed ? (
                  <button
                    type="button"
                    onClick={() => {
                      onSelectComment(thread)
                      toggleResolvedExpand(thread.id)
                    }}
                    className="truncate text-left text-xs text-muted-foreground hover:text-foreground"
                  >
                    {thread.messages[0]?.body ?? ''}
                  </button>
                ) : (
                  <>
                    {meta.detail && (
                      <div className="truncate rounded bg-muted/50 px-1.5 py-0.5 text-2xs text-muted-foreground">
                        {meta.detail}
                      </div>
                    )}

                    {/* 草稿原地编辑 */}
                    {isEditing ? (
                      <div className="flex flex-col gap-1.5">
                        <Textarea
                          autoFocus
                          rows={3}
                          value={editingBody}
                          onChange={(e) => setEditingBody(e.target.value)}
                          className="min-h-14 resize-none text-xs"
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault()
                              setEditingId(null)
                            } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                              e.preventDefault()
                              void handleSaveEdit(thread.id)
                            }
                          }}
                        />
                        <div className="flex justify-end gap-1">
                          <Button variant="ghost" size="2xs" onClick={() => setEditingId(null)}>
                            {t('comments.cancel')}
                          </Button>
                          <Button
                            variant="default"
                            size="2xs"
                            disabled={!editingBody.trim()}
                            onClick={() => void handleSaveEdit(thread.id)}
                          >
                            {t('comments.save')}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      /* 消息列表 */
                      <div className="flex flex-col gap-1.5">
                        {thread.messages.map((msg) => (
                          <div
                            key={msg.id}
                            className={`rounded px-2 py-1.5 text-xs leading-relaxed ${
                              msg.author === 'assistant'
                                ? 'bg-muted/60 text-foreground'
                                : 'bg-transparent px-0 py-0 text-foreground'
                            }`}
                          >
                            <div className="mb-0.5 flex items-center justify-between gap-1 text-3xs text-muted-foreground">
                              <span className="font-medium">
                                {msg.author === 'assistant' ? t('comments.authorAssistant') : t('comments.authorUser')}
                              </span>
                              {msg.resolvedAtVersion !== undefined && (
                                <span className="text-success">
                                  {t('comments.resolvedAt', { version: msg.resolvedAtVersion })}
                                </span>
                              )}
                            </div>
                            <div className="whitespace-pre-wrap break-words">{msg.body}</div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* 追问回复框 */}
                    {isReplying && (
                      <div className="flex flex-col gap-1.5 pt-1">
                        <Textarea
                          autoFocus
                          rows={2}
                          value={replyBody}
                          onChange={(e) => setReplyBody(e.target.value)}
                          placeholder={t('comments.replyPlaceholder')}
                          className="min-h-12 resize-none text-xs"
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault()
                              setReplyingId(null)
                            } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                              e.preventDefault()
                              void handleSubmitReply(thread.id, true)
                            }
                          }}
                        />
                        <div className="flex justify-end gap-1">
                          <Button variant="ghost" size="2xs" onClick={() => setReplyingId(null)}>
                            {t('comments.cancel')}
                          </Button>
                          <Button
                            variant="outline"
                            size="2xs"
                            disabled={!replyBody.trim()}
                            onClick={() => void handleSubmitReply(thread.id, false)}
                          >
                            {t('comments.replyOnly')}
                          </Button>
                          <Button
                            variant="default"
                            size="2xs"
                            disabled={dispatching || !replyBody.trim()}
                            onClick={() => void handleSubmitReply(thread.id, true)}
                            className="gap-1"
                          >
                            <IconSend className="size-3" aria-hidden="true" />
                            <span>{t('comments.replyAndSend')}</span>
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* 底部操作条 */}
                    {!isEditing && !isReplying && (
                      <div className="flex flex-wrap items-center justify-end gap-1 pt-0.5">
                        {thread.status === 'draft' && (
                          <>
                            <Button
                              variant="ghost"
                              size="2xs"
                              onClick={() => {
                                setEditingId(thread.id)
                                setEditingBody(thread.messages[0]?.body ?? '')
                              }}
                              className="gap-1 text-2xs"
                            >
                              <IconEdit className="size-3" aria-hidden="true" />
                              <span>{t('comments.edit')}</span>
                            </Button>
                            <Button
                              variant="outline"
                              size="2xs"
                              disabled={dispatching}
                              onClick={() => void onSendSingleDraft(thread.id)}
                              className="gap-1 text-2xs"
                            >
                              <IconSend className="size-3" aria-hidden="true" />
                              <span>{t('comments.sendNow')}</span>
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-2xs"
                              onClick={() => void onDeleteComment(thread.id)}
                              aria-label={t('comments.delete')}
                            >
                              <IconTrash className="size-3.5 text-muted-foreground" aria-hidden="true" />
                            </Button>
                          </>
                        )}

                        {thread.status === 'open' && (
                          <>
                            <Button
                              variant="ghost"
                              size="2xs"
                              onClick={() => {
                                setReplyingId(thread.id)
                                setReplyBody('')
                              }}
                              className="text-2xs"
                            >
                              {t('comments.reply')}
                            </Button>
                            <Button
                              variant="ghost"
                              size="2xs"
                              onClick={() => void onSetStatus(thread.id, 'resolved')}
                              className="gap-1 text-2xs"
                            >
                              <IconCheck className="size-3" aria-hidden="true" />
                              <span>{t('comments.resolve')}</span>
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-2xs"
                              onClick={() => void onDeleteComment(thread.id)}
                              aria-label={t('comments.delete')}
                            >
                              <IconTrash className="size-3.5 text-muted-foreground" aria-hidden="true" />
                            </Button>
                          </>
                        )}

                        {thread.status === 'resolved' && (
                          <>
                            <Button
                              variant="ghost"
                              size="2xs"
                              onClick={() => {
                                setReplyingId(thread.id)
                                setReplyBody('')
                              }}
                              className="text-2xs"
                            >
                              {t('comments.reply')}
                            </Button>
                            <Button
                              variant="ghost"
                              size="2xs"
                              onClick={() => void onSetStatus(thread.id, 'open')}
                              className="gap-1 text-2xs"
                            >
                              <IconRefresh className="size-3" aria-hidden="true" />
                              <span>{t('comments.reopen')}</span>
                            </Button>
                          </>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            )
          })}
        </div>
      </ScrollArea>
    </div>
  )
}
