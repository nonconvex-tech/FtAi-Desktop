import { useEffect, useRef, useState, type ReactNode } from 'react'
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
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

/**
 * 输入框草稿里的引用：三种数量芯片（审阅评论、对话批注、文件选区）与逐条引用 pill，分别是
 * ReviewCommentChip / MessageAnnotationChip / FileSelectionReferenceChip / ReferencePill。
 * 已发送消息里的对话批注与已选文本用 SentMessageAnnotations / SentFileSelections 直接展示内容，
 * 不再只留数量芯片；删除沿用调用方的逐条删除入口，组件不持有引用数组。
 */

// 数量芯片的触发器是自带样式的原生按钮，没有悬停底色。
const CHIP_TRIGGER =
  'soft-ring focus-visible:soft-ring-active inline-flex h-7 items-center gap-1.5 rounded-lg border border-border/70 bg-background px-2 text-xs font-medium text-foreground shadow-xs'
// 浮层每行的操作按钮：平时隐藏且不接指针，行悬停或键盘聚焦时显现。
const ROW_ACTION =
  'pointer-events-none shrink-0 text-muted-foreground opacity-0 hover:bg-transparent hover:text-foreground active:bg-transparent group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100'

/** 芯片外层：可删除时右侧悬停浮出描边圆形「全部删除」，前面用遮罩让数量文案尾部渐隐；芯片不为它预留宽度。 */
function ChipShell({
  children,
  removeAllLabel,
  onRemoveAll,
}: {
  children: ReactNode
  removeAllLabel: string
  onRemoveAll?(): void
}) {
  return (
    <div className="group/chip relative inline-flex">
      {children}
      {onRemoveAll && (
        <>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-px right-px z-10 w-12 rounded-r-xl bg-linear-to-r from-transparent via-background/90 to-background opacity-0 group-hover/chip:opacity-100 group-focus-within/chip:opacity-100"
          />
          <Button
            size="icon-2xs"
            variant="ghost"
            className="absolute right-1.5 top-1/2 z-20 size-5 shrink-0 -translate-y-1/2 rounded-full border border-border bg-background text-foreground opacity-0 hover:bg-background group-hover/chip:opacity-100 group-focus-within/chip:opacity-100 [&_svg]:size-3"
            aria-label={removeAllLabel}
            onClick={(event) => {
              event.stopPropagation()
              onRemoveAll()
            }}
          >
            <IconX className="size-3" />
          </Button>
        </>
      )}
    </div>
  )
}

function ChipTrigger({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <TooltipTrigger asChild>
      <button type="button" className={CHIP_TRIGGER} aria-label={label}>
        {icon}
        <span>{label}</span>
      </button>
    </TooltipTrigger>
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
   * 关闭请求延后一帧再消费，指针进入二级提示时详情保持打开。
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
    <ChipShell
      removeAllLabel={t('chat.quote.removeAllReviewComments')}
      onRemoveAll={onRemove && (() => onRemove(comments.map((item) => item.id)))}
    >
      <Tooltip
        open={open}
        onOpenChange={(next) => (next ? keepOpen() : requestClose())}
        disableHoverableContent={false}
      >
        <ChipTrigger icon={<IconMessage className="size-3.5 shrink-0 text-muted-foreground" />} label={label} />
        <TooltipContent
          side="top"
          align="start"
          className="w-88 max-w-[calc(100vw-1rem)] p-0 text-left"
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
                      disableHoverableContent={false}
                    >
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          className="soft-ring rounded-sm font-medium text-primary hover:underline focus-visible:soft-ring-active"
                          onClick={(event) => {
                            event.stopPropagation()
                            openFile(comment)
                          }}
                        >
                          {displayFileName(comment.path)}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="top" className="max-w-80 break-all">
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
                    size="icon-2xs"
                    variant="ghost"
                    className={ROW_ACTION}
                    aria-label={t('chat.quote.removeReviewComment', { location: reviewCommentLocation(comment) })}
                    onClick={() => onRemove([comment.id])}
                  >
                    <IconX className="size-3" />
                  </Button>
                )}
              </div>
            ))}
          </div>
        </TooltipContent>
      </Tooltip>
    </ChipShell>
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
    <ChipShell
      removeAllLabel={t('chat.quote.removeAllAnnotations')}
      onRemoveAll={onRemove && (() => onRemove(annotations.map((item) => item.reference.id)))}
    >
      {/* 全局 Tooltip 默认禁止鼠标移入内容；这里有删除按钮，必须局部保留 hover bridge。 */}
      <Tooltip open={open} onOpenChange={setOpen} disableHoverableContent={false}>
        <ChipTrigger icon={<IconMessage className="size-3.5 shrink-0 text-muted-foreground" />} label={label} />
        <TooltipContent side="top" align="start" className="w-80 max-w-[calc(100vw-1rem)] p-0 text-left">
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
                        <Button
                          size="icon-2xs"
                          variant="ghost"
                          className={ROW_ACTION}
                          aria-label={t('chat.quote.editAnnotationComment', { number: annotation.number })}
                          onClick={(event) => {
                            event.stopPropagation()
                            // 先收起详情再打开评论卡，评论卡不与详情浮层叠在一起。
                            setOpen(false)
                            onEdit(annotation.reference.id)
                          }}
                        >
                          <IconPencil className="size-3" />
                        </Button>
                      )}
                      {onRemove && (
                        <Button
                          size="icon-2xs"
                          variant="ghost"
                          className={ROW_ACTION}
                          aria-label={t('chat.quote.removeAnnotation', { number: annotation.number })}
                          onClick={() => onRemove([annotation.reference.id])}
                        >
                          <IconX className="size-3" />
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </TooltipContent>
      </Tooltip>
    </ChipShell>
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
    <ChipShell
      removeAllLabel={t('chat.quote.removeAllFileSelections')}
      onRemoveAll={onRemove && (() => onRemove(references.map((item) => item.id)))}
    >
      <Tooltip open={open} onOpenChange={setOpen} disableHoverableContent={false}>
        <ChipTrigger icon={<IconMessage className="size-3.5 shrink-0 text-muted-foreground" />} label={label} />
        <TooltipContent side="top" align="start" className="w-max max-w-[min(24rem,calc(100vw-1rem))] p-1 text-left">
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
                  <Button
                    size="icon-2xs"
                    variant="ghost"
                    className={'absolute right-2 top-0.5 size-4 ' + ROW_ACTION}
                    aria-label={t('chat.quote.removeFileSelection', { number: index + 1 })}
                    onClick={() => onRemove([reference.id])}
                  >
                    <IconX className="size-3" />
                  </Button>
                )}
              </div>
            ))}
          </div>
        </TooltipContent>
      </Tooltip>
    </ChipShell>
  )
}

/** 已发送消息里的引用块：沿用 Markdown 引用左侧竖线的原生样式，直接展示所选文本与评论，长文本悬停展开全文。 */
function SentQuoteCard({ content, comment, number }: { content: string; comment?: string; number?: number }) {
  const { t } = useCoreMessages()
  const full = referenceTooltipContent(content)
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          role="listitem"
          tabIndex={0}
          className="soft-ring focus-visible:soft-ring-active max-w-full rounded-r-md border-l border-border pl-2.5 text-left text-xs leading-5"
        >
          <div className="flex items-start gap-2">
            {number === undefined ? (
              <IconQuote className="mt-0.5 size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : (
              <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary/12 text-2xs font-semibold leading-none tabular-nums text-primary">
                {number}
              </span>
            )}
            <div className="min-w-0 flex-1">
              <div className="line-clamp-3 whitespace-pre-wrap break-words text-foreground">{content}</div>
              {comment && (
                <div className="mt-1 flex items-start gap-1.5">
                  <span className="shrink-0 text-muted-foreground">{t('chat.quote.userCommentLabel')}</span>
                  <div className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground">{comment}</div>
                </div>
              )}
            </div>
          </div>
        </div>
      </TooltipTrigger>
      <TooltipContent className="max-w-md whitespace-pre-wrap text-left">
        <div className="text-muted-foreground">{t('chat.quote.selectedTextLabel')}</div>
        <div className="break-words text-foreground">{full}</div>
        {comment && (
          <div className="mt-1.5 border-t border-border/60 pt-1.5">
            <div className="text-muted-foreground">{t('chat.quote.userCommentLabel')}</div>
            <div className="break-words text-foreground">{comment}</div>
          </div>
        )}
      </TooltipContent>
    </Tooltip>
  )
}

/** 已发送消息里的对话批注：逐条展示所选文本与评论，编号与正文高亮气泡一致。 */
export function SentMessageAnnotations({ annotations }: { annotations: readonly NumberedMessageAnnotation[] }) {
  const { t } = useCoreMessages()
  return (
    <div role="list" aria-label={t('chat.quote.annotationCount', { count: annotations.length })} className="flex max-w-full flex-col gap-1.5">
      {annotations.map((annotation) => (
        <SentQuoteCard
          key={annotation.reference.id}
          content={annotation.reference.content ?? ''}
          comment={annotation.reference.comment}
          number={annotation.number}
        />
      ))}
    </div>
  )
}

/** 已发送消息里的已选文本（含历史还原的消息引用）：逐条展示所引文本与评论。 */
export function SentFileSelections({ references }: { references: readonly FileSelectionChatReference[] }) {
  const { t } = useCoreMessages()
  return (
    <div role="list" aria-label={t('chat.quote.fileSelectionListLabel')} className="flex max-w-full flex-col gap-1.5">
      {references.map((reference) => (
        <SentQuoteCard key={reference.id} content={reference.content ?? ''} comment={reference.comment} />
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
    <span
      tabIndex={0}
      className="soft-ring focus-visible:soft-ring-active group/pill inline-flex max-w-[18rem] items-center gap-1 rounded-md border border-border/60 bg-muted/80 px-1.5 py-0.5 text-2xs text-foreground shadow-xs"
    >
      <IconQuote className="size-2.5 shrink-0 text-muted-foreground" />
      <span className="truncate">{label}</span>
      {onRemove && (
        <button
          type="button"
          className="soft-ring focus-visible:soft-ring-active shrink-0 rounded-sm text-muted-foreground opacity-0 group-hover/pill:opacity-100 focus-visible:opacity-100 hover:text-foreground"
          aria-label={t('chat.quote.removeReference', { label })}
          onClick={() => onRemove(reference.id)}
        >
          <IconX className="size-3" />
        </button>
      )}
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
