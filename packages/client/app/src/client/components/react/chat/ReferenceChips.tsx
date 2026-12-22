import { useState, type ReactNode } from 'react'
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
import { markdownDisplayText } from '@/composables/react/markdown'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useOptionalShell } from '@/composables/react/useShell'
import { cn } from '@/lib/utils'
import { Badge } from '../ui/Badge'
import { Button } from '../ui/Button'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../ui/HoverCard'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

/**
 * 输入框草稿里的引用：三种数量芯片（审阅评论、对话批注、文件选区）与逐条引用 pill，分别是
 * ReviewCommentChip / MessageAnnotationChip / FileSelectionReferenceChip / ReferencePill。
 * 已发送消息里的对话批注与已选文本用 SentMessageAnnotations / SentFileSelections 直接展示内容，
 * 不再只留数量芯片；删除沿用调用方的逐条删除入口，组件不持有引用数组。
 */

const referenceTexts = new WeakMap<ChatReference, string>()
/** 展示用的文字：对话消息的引用是 Markdown，去掉标记；文件选区是源码，原样显示。引用对象不可变，按对象缓存，打字时不重复解析。 */
export function referenceText(reference: ChatReference): string {
  const content = reference.content ?? ''
  if (reference.origin.type !== 'message') return content
  let text = referenceTexts.get(reference)
  if (text === undefined) referenceTexts.set(reference, text = markdownDisplayText(content))
  return text
}

/**
 * 数量芯片：悬停或聚焦时浮出详情卡；可删除时右侧紧跟「全部删除」。
 * open 由需要主动收起详情的调用方受控，其余不传。
 */
function CountChip({
  label,
  removeAllLabel,
  onRemoveAll,
  open,
  onOpenChange,
  contentClassName,
  children,
}: {
  label: string
  removeAllLabel: string
  onRemoveAll?(): void
  open?: boolean
  onOpenChange?(open: boolean): void
  contentClassName: string
  children: ReactNode
}) {
  return (
    <div className="inline-flex items-center gap-0.5">
      <HoverCard open={open} onOpenChange={onOpenChange} openDelay={200} closeDelay={100}>
        <HoverCardTrigger asChild>
          <Button variant="outline" size="sm">
            <IconMessage />
            {label}
          </Button>
        </HoverCardTrigger>
        <HoverCardContent
          side="top"
          align="start"
          className={cn('max-w-(--radix-hover-card-content-available-width) p-0 text-left', contentClassName)}
        >
          {children}
        </HoverCardContent>
      </HoverCard>
      {onRemoveAll && (
        <Button size="icon-xs" variant="ghost" aria-label={removeAllLabel} onClick={onRemoveAll}>
          <IconX />
        </Button>
      )}
    </div>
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
  const [open, setOpen] = useState(false)
  function openFile(comment: ReviewComment) {
    // 在右栏预览并定位到评论起始行；没有外壳（或右栏不可用）时退回内容预览。
    if (!shell?.panels.openFile(comment.path, sessionId, true, comment.startLine))
      void app.content.previewFile(comment.path, sessionId)
    setOpen(false)
  }
  return (
    <CountChip
      label={t('chat.quote.reviewCommentCount', { count: comments.length })}
      removeAllLabel={t('chat.quote.removeAllReviewComments')}
      onRemoveAll={onRemove && (() => onRemove(comments.map((item) => item.id)))}
      open={open}
      onOpenChange={setOpen}
      contentClassName="w-88"
    >
      <div
        role="list"
        className="max-h-72 divide-y divide-border overflow-y-auto overscroll-contain"
        aria-label={t('chat.quote.reviewCommentListLabel')}
      >
        {comments.map((comment) => (
          <div key={comment.id} role="listitem" className="flex items-start gap-2.5 px-3 py-2.5">
            <IconFileCode className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1 text-xs leading-5">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button variant="link" size="xs" onClick={() => openFile(comment)}>
                      {displayFileName(comment.path)}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="break-all">
                    {displayWorkspaceFilePath(comment.path, { cwd, homeDir })}
                  </TooltipContent>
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
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={t('chat.quote.removeReviewComment', { location: reviewCommentLocation(comment) })}
                onClick={() => onRemove([comment.id])}
              >
                <IconX />
              </Button>
            )}
          </div>
        ))}
      </div>
    </CountChip>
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
    <CountChip
      label={label}
      removeAllLabel={t('chat.quote.removeAllAnnotations')}
      onRemoveAll={onRemove && (() => onRemove(annotations.map((item) => item.reference.id)))}
      open={open}
      onOpenChange={setOpen}
      contentClassName="w-80"
    >
      <div className="max-h-72 divide-y divide-border overflow-y-auto overscroll-contain" aria-label={label}>
        {annotations.map((annotation) => (
          <div key={annotation.reference.id} className="flex items-start gap-2.5 px-3 py-2.5">
            <span className="w-5 shrink-0 pt-px text-xs leading-5 text-muted-foreground">{annotation.number}.</span>
            <div className="min-w-0 flex-1 break-words text-xs leading-5">
              <div className="text-muted-foreground">{t('chat.quote.selectedTextLabel')}</div>
              <div className="text-foreground">{referenceTooltipContent(referenceText(annotation.reference))}</div>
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
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={t('chat.quote.editAnnotationComment', { number: annotation.number })}
                    onClick={() => {
                      // 先收起详情再打开评论卡，评论卡不与详情浮层叠在一起。
                      setOpen(false)
                      onEdit(annotation.reference.id)
                    }}
                  >
                    <IconPencil />
                  </Button>
                )}
                {onRemove && (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={t('chat.quote.removeAnnotation', { number: annotation.number })}
                    onClick={() => onRemove([annotation.reference.id])}
                  >
                    <IconX />
                  </Button>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </CountChip>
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
  const { t } = useCoreMessages()
  return (
    <CountChip
      label={t('chat.quote.fileSelectionCount', { count: references.length })}
      removeAllLabel={t('chat.quote.removeAllFileSelections')}
      onRemoveAll={onRemove && (() => onRemove(references.map((item) => item.id)))}
      contentClassName="w-max max-w-sm p-1"
    >
      <div
        role="list"
        className="max-h-72 overflow-y-auto overscroll-contain"
        aria-label={t('chat.quote.fileSelectionListLabel')}
      >
        {references.map((reference, index) => (
          <div key={reference.id} role="listitem" className="flex min-w-0 items-start gap-1 px-2 py-0.5">
            <span className="line-clamp-3 min-w-0 flex-1 break-words text-xs leading-5 text-foreground">
              {t('chat.quote.fileSelectionPreview', { text: fileSelectionPreview(referenceText(reference)) })}
            </span>
            {onRemove && (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={t('chat.quote.removeFileSelection', { number: index + 1 })}
                onClick={() => onRemove([reference.id])}
              >
                <IconX />
              </Button>
            )}
          </div>
        ))}
      </div>
    </CountChip>
  )
}

/** 引用的详情：所选文本与评论。已发送的引用卡片与回复里的引用链接悬停时共用。 */
export function QuoteDetails({ content, comment }: { content: string; comment?: string }) {
  const { t } = useCoreMessages()
  return (
    <>
      <div className="text-muted-foreground">{t('chat.quote.selectedTextLabel')}</div>
      <div className="break-words text-foreground">{referenceTooltipContent(content)}</div>
      {comment && (
        <div className="mt-1.5 border-t border-border pt-1.5">
          <div className="text-muted-foreground">{t('chat.quote.userCommentLabel')}</div>
          <div className="break-words text-foreground">{comment}</div>
        </div>
      )}
    </>
  )
}

/**
 * 已发送消息里的引用块：沿用 Markdown 引用左侧竖线的原生样式，直接展示所选文本与评论，长文本悬停展开全文。
 * 来源还找得到时点击跳回原文。
 */
function SentQuoteCard({ content, comment, number, onReveal }: { content: string; comment?: string; number?: number; onReveal?(): void }) {
  const { t } = useCoreMessages()
  const body = (
    <span className="flex items-start gap-2">
      {number === undefined ? (
        <IconQuote className="mt-0.5 size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      ) : (
        <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary/12 text-xs font-semibold leading-none tabular-nums text-primary">
          {number}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="line-clamp-3 whitespace-pre-wrap break-words text-foreground">{content}</span>
        {comment && (
          <span className="mt-1 flex items-start gap-1.5">
            <span className="shrink-0 text-muted-foreground">{t('chat.quote.userCommentLabel')}</span>
            <span className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground">{comment}</span>
          </span>
        )}
      </span>
    </span>
  )
  const frame = 'focus-ring block max-w-full rounded-r-md border-l border-border pl-2.5 text-left text-xs leading-5'
  return (
    <div role="listitem" className="flex max-w-full">
      <Tooltip>
        <TooltipTrigger asChild>
          {onReveal ? (
            <button type="button" className={cn(frame, 'hover:border-primary')} onClick={onReveal}>{body}</button>
          ) : (
            <div tabIndex={0} className={frame}>{body}</div>
          )}
        </TooltipTrigger>
        <TooltipContent className="max-w-md whitespace-pre-wrap text-left">
          <QuoteDetails content={content} comment={comment} />
        </TooltipContent>
      </Tooltip>
    </div>
  )
}

/** 已发送消息里的对话批注：逐条展示所选文本与评论，编号与正文高亮气泡一致。 */
export function SentMessageAnnotations({ annotations, onReveal }: { annotations: readonly NumberedMessageAnnotation[]; onReveal(id: string): void }) {
  const { t } = useCoreMessages()
  return (
    <div role="list" aria-label={t('chat.quote.annotationCount', { count: annotations.length })} className="flex max-w-full flex-col gap-1.5">
      {annotations.map((annotation) => (
        <SentQuoteCard
          key={annotation.reference.id}
          content={referenceText(annotation.reference)}
          comment={annotation.reference.comment}
          number={annotation.number}
          onReveal={() => onReveal(annotation.reference.id)}
        />
      ))}
    </div>
  )
}

/** 已发送消息里的已选文本（含历史还原的消息引用）：逐条展示所引文本与评论。 */
export function SentFileSelections({ references, onReveal }: { references: readonly FileSelectionChatReference[]; onReveal(id: string): void }) {
  const { t } = useCoreMessages()
  return (
    <div role="list" aria-label={t('chat.quote.fileSelectionListLabel')} className="flex max-w-full flex-col gap-1.5">
      {references.map((reference) => (
        <SentQuoteCard
          key={reference.id}
          content={referenceText(reference)}
          comment={reference.comment}
          onReveal={reference.origin.type === 'message' && reference.origin.position ? () => onReveal(reference.id) : undefined}
        />
      ))}
    </div>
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
  const pill = (
    <span tabIndex={0} className="focus-ring inline-flex max-w-72 rounded-full">
      <Badge className="group/pill min-w-0 shrink">
        <IconQuote />
        <span className="truncate">{label}</span>
        {onRemove && (
          // 24px 的按钮放进 20px 的芯片，用负外边距抵消，不撑高芯片。
          <Button
            size="icon-xs"
            variant="ghost"
            className="-my-1 -mr-1 opacity-0 group-hover/pill:opacity-100 focus-visible:opacity-100"
            aria-label={t('chat.quote.removeReference', { label })}
            onClick={() => onRemove(reference.id)}
          >
            <IconX />
          </Button>
        )}
      </Badge>
    </span>
  )
  // pointer 形态无内容可展开（整文件引用只有路径），不套 tooltip。
  if (!full) return pill
  return (
    <Tooltip>
      <TooltipTrigger asChild>{pill}</TooltipTrigger>
      <TooltipContent className="max-w-md whitespace-pre-wrap text-left">{full}</TooltipContent>
    </Tooltip>
  )
}
