import { useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { IconFileCode, IconMessage, IconPencil, IconQuote, IconX } from '@tabler/icons-react'
import type { FileSelectionChatReference, NumberedMessageAnnotation } from '@/lib/chat-annotation'
import {
  fileSelectionPreview,
  referencePlaceholder,
  referenceTooltipContent,
  type ChatReference,
} from '@/lib/chat-reference'
import { displayFileName, displayWorkspaceFilePath } from '@/lib/path-display'
import { reviewCommentLocation, type ReviewComment } from '@/lib/review-comment'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import { Chip, HoverCard, HoverCardContent, HoverCardTrigger, IconButton, Tooltip } from '@ftai/design-system'

/**
 * 输入框草稿里的引用：三种数量芯片（审阅评论、对话批注、文件选区）与逐条引用 pill，分别是
 * ReviewCommentChip / MessageAnnotationChip / FileSelectionReferenceChip / ReferencePill。
 * 不传 onRemove 即只读（已发送消息里用）；删除沿用调用方的逐条删除入口，组件不持有引用数组。
 * 数量芯片的详情里有删除、编辑按钮，要能移进去操作，用 HoverCard 而不是只作标签的 Tooltip。
 */

// 浮层每行的操作按钮：平时隐藏且不接指针，行悬停或键盘聚焦时显现。
const ROW_ACTION =
  'pointer-events-none shrink-0 opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100'

/** 数量芯片：芯片本体是详情浮层的触发器（悬停或键盘聚焦打开），可删除时末尾常驻「全部删除」。 */
function CountChip({ label, removeAllLabel, onRemoveAll }: { label: string; removeAllLabel: string; onRemoveAll?(): void }) {
  return (
    <HoverCardTrigger asChild>
      {onRemoveAll ? (
        <Chip tabIndex={0} icon={<IconMessage />} onRemove={onRemoveAll} removeLabel={removeAllLabel}>
          {label}
        </Chip>
      ) : (
        <Chip tabIndex={0} icon={<IconMessage />}>
          {label}
        </Chip>
      )}
    </HoverCardTrigger>
  )
}

const noHome = createStore(() => ({ homeDir: '' }))

/** 待发送的审阅评论：每条有文件图标、可点击的文件名（悬停看完整路径）、侧别与行号。 */
export function ReviewCommentChip({
  comments,
  cwd,
  sessionId,
  onRemove,
}: {
  comments: readonly ReviewComment[]
  cwd?: string
  sessionId?: string
  onRemove?(ids: readonly string[]): void
}) {
  const app = useApplication(),
    shell = useOptionalShell(),
    { t } = useCoreMessages()
  const homeDir = useStore(shell?.sidebar.store ?? noHome, (state) => state.homeDir)
  const [open, setOpen] = useState(false),
    [pathOpen, setPathOpen] = useState<string | null>(null)
  const activePath = useRef<string | null>(null),
    closeRequested = useRef(false),
    frame = useRef<number | null>(null)
  const label = t('chat.quote.reviewCommentCount', { count: comments.length })
  function cancelFrame() {
    if (frame.current === null) return
    cancelAnimationFrame(frame.current)
    frame.current = null
  }
  useEffect(() => cancelFrame, [])
  /**
   * 文件路径提示经 body Portal 渲染，不是详情浮层的 DOM 后代：
   * 关闭请求延后一帧再消费，路径提示开着时详情保持打开。
   */
  function closeWhenSafe() {
    cancelFrame()
    frame.current = requestAnimationFrame(() => {
      frame.current = null
      if (closeRequested.current && !activePath.current) setOpen(false)
    })
  }
  function keepOpen() {
    closeRequested.current = false
    cancelFrame()
    setOpen(true)
  }
  function requestClose() {
    closeRequested.current = true
    closeWhenSafe()
  }
  function updatePath(id: string, next: boolean) {
    if (next) {
      activePath.current = id
      setPathOpen(id)
      cancelFrame()
      setOpen(true)
      return
    }
    if (activePath.current !== id) return
    activePath.current = null
    setPathOpen(null)
    if (closeRequested.current) closeWhenSafe()
  }
  function openFile(comment: ReviewComment) {
    // 在右栏预览并定位到评论起始行；没有外壳（或右栏不可用）时退回内容预览。
    if (!shell?.panels.openFile(comment.path, sessionId, true, comment.startLine))
      void app.content.previewFile(comment.path, sessionId)
    cancelFrame()
    activePath.current = null
    closeRequested.current = false
    setPathOpen(null)
    setOpen(false)
  }
  return (
    <HoverCard
      open={open}
      onOpenChange={(next) => (next ? keepOpen() : requestClose())}
    >
      <CountChip
        label={label}
        removeAllLabel={t('chat.quote.removeAllReviewComments')}
        onRemoveAll={onRemove && (() => onRemove(comments.map((item) => item.id)))}
      />
        <HoverCardContent
          side="top"
          align="start"
          className="w-88 max-w-[calc(100vw-1rem)] p-0"
          onPointerEnter={keepOpen}
          onPointerLeave={requestClose}
        >
          <div
            role="list"
            className="max-h-72 divide-y divide-border/60 overflow-y-auto overscroll-contain"
            aria-label={t('chat.quote.reviewCommentListLabel')}
          >
            {comments.map((comment) => (
              <div key={comment.id} role="listitem" className="group/row flex items-start gap-2.5 px-3 py-2.5">
                <IconFileCode className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1 text-xs leading-5">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <Tooltip
                      open={pathOpen === comment.id}
                      onOpenChange={(next) => updatePath(comment.id, next)}
                      content={displayWorkspaceFilePath(comment.path, { cwd, homeDir })}
                      side="top"
                    >
                      <button
                        type="button"
                        className="soft-ring rounded-sm font-medium text-link hover:underline focus-visible:soft-ring-active"
                        onClick={(event) => {
                          event.stopPropagation()
                          openFile(comment)
                        }}
                      >
                        {displayFileName(comment.path)}
                      </button>
                    </Tooltip>
                    <span className="text-foreground">
                      {t(comment.side === 'left' ? 'chat.quote.reviewCommentSideLeft' : 'chat.quote.reviewCommentSideRight')}
                    </span>
                    <span className="text-muted-foreground">
                      {comment.startLine === comment.endLine
                        ? String(comment.startLine)
                        : `${comment.startLine}–${comment.endLine}`}
                    </span>
                  </div>
                  <div className="whitespace-pre-wrap break-words text-foreground">{comment.comment}</div>
                </div>
                {onRemove && (
                  <IconButton
                    size="xs"
                    variant="subtle"
                    className={ROW_ACTION}
                    label={t('chat.quote.removeReviewComment', { location: reviewCommentLocation(comment) })}
                    onClick={() => onRemove([comment.id])}
                    icon={<IconX className="size-3" />}
                  />
                )}
              </div>
            ))}
          </div>
        </HoverCardContent>
    </HoverCard>
  )
}

/** 对话消息片段的编号批注：详情按编号纵排所选文本与评论，可编辑时行内有铅笔。 */
export function MessageAnnotationChip({
  annotations,
  onRemove,
  onEdit,
}: {
  annotations: readonly NumberedMessageAnnotation[]
  onRemove?(ids: readonly string[]): void
  onEdit?(id: string): void
}) {
  const { t } = useCoreMessages(),
    [open, setOpen] = useState(false)
  const label = t('chat.quote.annotationCount', { count: annotations.length })
  return (
    <HoverCard open={open} onOpenChange={setOpen}>
      <CountChip
        label={label}
        removeAllLabel={t('chat.quote.removeAllAnnotations')}
        onRemoveAll={onRemove && (() => onRemove(annotations.map((item) => item.reference.id)))}
      />
        <HoverCardContent side="top" align="start" className="w-80 max-w-[calc(100vw-1rem)] p-0">
          <div className="max-h-72 overflow-y-auto overscroll-contain" aria-label={label}>
            <div className="divide-y divide-border/60">
              {annotations.map((annotation) => (
                <div key={annotation.reference.id} className="group/row flex items-start gap-2.5 px-3 py-2.5">
                  <span className="w-5 shrink-0 pt-px text-xs leading-5 text-muted-foreground">{annotation.number}.</span>
                  <div className="min-w-0 flex-1 break-words text-xs leading-5">
                    <div className="text-muted-foreground">{t('chat.quote.selectedTextLabel')}</div>
                    <div className="text-foreground">{referenceTooltipContent(annotation.reference.content ?? '')}</div>
                    {annotation.reference.comment && (
                      <div className="mt-1.5">
                        <div className="text-muted-foreground">{t('chat.quote.userCommentLabel')}</div>
                        <div className="whitespace-pre-wrap text-foreground">{annotation.reference.comment}</div>
                      </div>
                    )}
                  </div>
                  {(onEdit || onRemove) && (
                    <div className="flex shrink-0 items-start gap-0.5">
                      {onEdit && (
                        <IconButton
                          size="xs"
                          variant="subtle"
                          className={ROW_ACTION}
                          label={t('chat.quote.editAnnotationComment', { number: annotation.number })}
                          onClick={(event) => {
                            event.stopPropagation()
                            // 先收起详情再打开评论卡，评论卡不与详情浮层叠在一起。
                            setOpen(false)
                            onEdit(annotation.reference.id)
                          }}
                          icon={<IconPencil className="size-3" />}
                        />
                      )}
                      {onRemove && (
                        <IconButton
                          size="xs"
                          variant="subtle"
                          className={ROW_ACTION}
                          label={t('chat.quote.removeAnnotation', { number: annotation.number })}
                          onClick={() => onRemove([annotation.reference.id])}
                          icon={<IconX className="size-3" />}
                        />
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </HoverCardContent>
    </HoverCard>
  )
}

/** 文件文字选区聚合成一个数量芯片；详情只按添加顺序列出压平后的文本，不展示路径与行号。 */
export function FileSelectionReferenceChip({
  references,
  onRemove,
}: {
  references: readonly FileSelectionChatReference[]
  onRemove?(ids: readonly string[]): void
}) {
  const { t } = useCoreMessages(),
    [open, setOpen] = useState(false)
  const label = t('chat.quote.fileSelectionCount', { count: references.length })
  return (
    <HoverCard open={open} onOpenChange={setOpen}>
      <CountChip
        label={label}
        removeAllLabel={t('chat.quote.removeAllFileSelections')}
        onRemoveAll={onRemove && (() => onRemove(references.map((item) => item.id)))}
      />
        <HoverCardContent side="top" align="start" className="w-max max-w-[min(24rem,calc(100vw-1rem))] p-1">
          <div
            role="list"
            className="max-h-72 overflow-y-auto overscroll-contain"
            aria-label={t('chat.quote.fileSelectionListLabel')}
          >
            {references.map((reference, index) => (
              <div key={reference.id} role="listitem" className="group/row relative flex min-w-0 rounded-md px-2 py-0.5">
                <span className="line-clamp-3 min-w-0 flex-1 break-words pr-5 text-xs leading-4 text-foreground">
                  {t('chat.quote.fileSelectionPreview', { text: fileSelectionPreview(reference.content ?? '') })}
                </span>
                {onRemove && (
                  // 贴在三行预览的右上角，文字右侧留了 pr-5 给它
                  <IconButton
                    variant="subtle"
                    size="inline"
                    className={'absolute right-1.5 top-0 ' + ROW_ACTION}
                    label={t('chat.quote.removeFileSelection', { number: index + 1 })}
                    onClick={() => onRemove([reference.id])}
                    icon={<IconX />}
                  />
                )}
              </div>
            ))}
          </div>
        </HoverCardContent>
    </HoverCard>
  )
}

/** 逐条引用 pill：文件引用显示文件名（与行号），消息片段显示内容摘录；有内容时悬停展开全文。 */
export function ReferencePill({ reference, onRemove }: { reference: ChatReference; onRemove?(id: string): void }) {
  const { t } = useCoreMessages(),
    { origin } = reference
  // 摘录为空时才用到这个标签（纯空白选区），正常情况下显示内容摘录。
  const fallback = t(origin.type === 'message' && origin.role === 'assistant' ? 'chat.quote.pillAssistant' : 'chat.quote.pillUser')
  const label = referencePlaceholder(reference, fallback).replace(/^@/, '')
  // 过长时截断，提示不该变成滚动容器。
  const full = reference.content ? referenceTooltipContent(reference.content) : ''
  const removal = onRemove ? { onRemove: () => onRemove(reference.id), removeLabel: t('chat.quote.removeReference', { label }) } : {}
  // pointer 形态无内容可展开（整文件引用只有路径），不套 tooltip，芯片本体也不进 Tab 顺序。
  if (!full)
    return (
      <Chip icon={<IconQuote />} className="max-w-[18rem]" {...removal}>
        {label}
      </Chip>
    )
  return (
    <Tooltip content={<span className="whitespace-pre-wrap">{full}</span>}>
      <Chip tabIndex={0} icon={<IconQuote />} className="max-w-[18rem]" {...removal}>
        {label}
      </Chip>
    </Tooltip>
  )
}
