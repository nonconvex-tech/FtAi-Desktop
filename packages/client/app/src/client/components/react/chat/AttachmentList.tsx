import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  IconFile,
  IconFileCode,
  IconFileMusic,
  IconFileSpreadsheet,
  IconFileText,
  IconFileTypePdf,
  IconFileZip,
  IconPresentation,
  IconVideo,
  IconX,
} from '@tabler/icons-react'
import type { ChatAttachment } from '@/types'
import { attachmentFileCategory, fileExtension } from '@/lib/chat-attachment'
import { cn } from '@ftai/design-system'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { MessageImage } from './Images'

function fileIcon(attachment: ChatAttachment) {
  switch (attachmentFileCategory(attachment.name || attachment.path)) {
    case 'pdf': return IconFileTypePdf
    case 'document':
    case 'text': return IconFileText
    case 'spreadsheet': return IconFileSpreadsheet
    case 'presentation': return IconPresentation
    case 'code': return IconFileCode
    case 'archive': return IconFileZip
    case 'audio': return IconFileMusic
    case 'video': return IconVideo
    default: return IconFile
  }
}

/** 文件名只在确实溢出时才加右侧渐隐遮罩，宽度变化后重新判断。 */
function FadeName({ text }: { text: string }) {
  const element = useRef<HTMLSpanElement>(null),
    [fade, setFade] = useState(false)
  useLayoutEffect(() => {
    const node = element.current
    if (!node) return
    const update = () => setFade(node.scrollWidth > node.clientWidth + 1)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text])
  return (
    <span
      ref={element}
      className={cn(
        'block min-w-0 overflow-hidden whitespace-nowrap text-sm font-medium',
        fade && '[mask-image:linear-gradient(to_right,currentColor_calc(100%-1.5rem),transparent)]',
      )}
    >
      {text}
    </span>
  )
}

/**
 * 附件列表：图片为缩略图并共用一个灯箱，文件为 256px 宽的卡片，点击在文件夹中显示。
 * 传 onRemove 即输入框草稿：卡内右上角常显移除按钮，缩略图不可拖动（本来就在输入框里）。
 */
export function AttachmentList({
  attachments,
  onRemove,
  className,
}: {
  attachments: readonly ChatAttachment[]
  onRemove?(id: string): void
  className?: string
}) {
  const app = useApplication(),
    { t } = useCoreMessages()
  const [opening, setOpening] = useState<string | null>(null),
    live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  const onlyImages = attachments.every((attachment) => attachment.kind === 'image')
  // 宿主历史还原的图片没有本地路径，向宿主读取。
  const gallery = useMemo(
    () =>
      attachments
        .filter((attachment) => attachment.kind === 'image')
        .map((attachment) => ({
          id: attachment.id,
          path: attachment.hostAttachment ? undefined : attachment.canonicalPath ?? attachment.path,
          attachment: attachment.hostAttachment,
          name: attachment.name,
        })),
    [attachments],
  )
  async function reveal(attachment: ChatAttachment) {
    if (opening) return
    setOpening(attachment.id)
    try {
      // 本地文件可能已被外部移动或删除，宿主副本也可能读不到；失败只记日志。
      await app.content.revealAttachment(attachment)
    } finally {
      if (live.current) setOpening(null)
    }
  }
  function removeButton(attachment: ChatAttachment) {
    return (
      onRemove && (
        <button
          type="button"
          className="soft-ring absolute right-1 top-1 flex size-5 shrink-0 items-center justify-center rounded-full bg-background/85 text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:soft-ring-active"
          aria-label={t('chat.attachments.remove', { name: attachment.name })}
          onClick={(event) => {
            event.stopPropagation()
            onRemove(attachment.id)
          }}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <IconX className="size-3.5" />
        </button>
      )
    )
  }
  if (!attachments.length) return null
  return (
    <div className={cn('flex min-w-0 flex-wrap gap-2', className)} aria-label={t('chat.attachments.listLabel')}>
      {attachments.map((attachment) => {
        const extension = fileExtension(attachment.name),
          format = fileExtension(attachment.name || attachment.path),
          Icon = fileIcon(attachment)
        return (
          <Tooltip key={attachment.id}>
            <TooltipTrigger asChild>
              {attachment.kind === 'image' ? (
                <span className="relative inline-flex shrink-0">
                  <MessageImage
                    path={attachment.hostAttachment ? undefined : attachment.canonicalPath ?? attachment.path}
                    attachment={attachment.hostAttachment}
                    name={attachment.name}
                    thumbnail
                    compact={!onlyImages}
                    gallery={gallery}
                    index={gallery.findIndex((image) => image.id === attachment.id)}
                    openLabel={t('chat.attachments.previewTitle', { name: attachment.name })}
                    title={t('chat.attachments.previewTitle', { name: attachment.name })}
                    draggable={!onRemove}
                  />
                  {removeButton(attachment)}
                </span>
              ) : (
                <div
                  role="button"
                  tabIndex={0}
                  className="soft-ring relative flex h-[54px] w-64 max-w-full cursor-pointer items-center gap-2 rounded-xl border border-border/70 bg-background/80 px-2 pr-7 text-foreground shadow-xs hover:bg-accent/80 focus-visible:soft-ring-active"
                  aria-label={t('chat.attachments.reveal', { name: attachment.name })}
                  aria-busy={opening === attachment.id}
                  onClick={() => void reveal(attachment)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    void reveal(attachment)
                  }}
                >
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                    <Icon className="size-6" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <FadeName text={extension ? attachment.name.slice(0, -(extension.length + 1)) : attachment.name} />
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {format ? format.toUpperCase() : t('chat.attachments.genericFormat')}
                    </span>
                  </span>
                  {removeButton(attachment)}
                </div>
              )}
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-96 break-all">
              {attachment.path || attachment.name}
            </TooltipContent>
          </Tooltip>
        )
      })}
    </div>
  )
}
