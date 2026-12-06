import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import {
  IconCornerDownRight,
  IconDots,
  IconMessages,
  IconPencil,
  IconPlaylistAdd,
  IconPlaylistX,
  IconStackPush,
  IconTrash,
} from '@tabler/icons-react'
import { cloneQueuedMessagePayload, type QueuedMessage } from '@/lib/message-queue'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { cn } from '@/lib/utils'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/DropdownMenu'

import { STATUS_ICON, STATUS_ROW, STATUS_TITLE } from './composer-status'

const PILL = 'shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-2xs leading-4 text-muted-foreground'

/**
 * 状态卡里的宿主队列镜像：停着时顶部一行说明，每条消息单行。
 * 删除、插话、转到侧聊与编辑都走已有的 sending / sideChats 门禁；同一条同时只做一次，进行中该行按钮禁用。
 */
export function QueuedMessageList({
  sessionId,
  items,
  parked,
  steerable,
  className,
}: {
  sessionId: string
  items: readonly QueuedMessage[]
  /** 宿主没在运行（压缩也算运行）：这些消息停着，下一次发送时先发出。 */
  parked: boolean
  /** 宿主在运行，排队的消息可以转成插话。 */
  steerable: boolean
  className?: string
}) {
  const app = useApplication(),
    { t } = useCoreMessages()
  const sideChat = useStore(
    app.workspace.store,
    (state) => !!state.sessions.get(sessionId)?.ephemeralKind,
  )
  const queueMode = useStore(app.workspace.store, (state) => state.queueModeEnabled)
  const stopping = useStore(
    app.chat.store,
    (state) => !!state.sessions.get(sessionId)?.stopping,
  )
  // 「在侧边对话中打开」是否可用随侧聊转移与会话占用变化。
  useStore(app.sideChats.store)
  useStore(app.workspace.store, (state) => state.operatingSessionIds)
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const pending = useRef(new Set<string>()),
    live = useRef(true),
    list = useRef<HTMLDivElement>(null),
    tops = useRef(new Map<string, number>())
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  // 行位置变了先放回旧位置，再用 150ms 过渡回来；减少动效时直接跳。
  useLayoutEffect(() => {
    const root = list.current
    if (!root) return
    const reduce = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const next = new Map<string, number>()
    for (const row of root.querySelectorAll<HTMLElement>('[data-queued-id]')) {
      const id = row.dataset.queuedId!,
        top = row.offsetTop,
        previous = tops.current.get(id)
      next.set(id, top)
      if (reduce || previous === undefined || previous === top) continue
      row.style.transition = 'none'
      row.style.transform = `translateY(${previous - top}px)`
      void row.offsetHeight
      row.style.transition = 'transform 150ms var(--app-motion-ease)'
      row.style.transform = ''
    }
    tops.current = next
  }, [items])
  /** 对这一条做一次操作；同一条同时只做一次。 */
  async function run(id: string, action: () => Promise<unknown>) {
    // 同步登记，连点两次在重渲染前也只执行一次；state 只负责禁用按钮。
    if (pending.current.has(id)) return
    pending.current.add(id)
    setBusy(new Set(pending.current))
    try {
      await action()
    } finally {
      pending.current.delete(id)
      if (live.current) setBusy(new Set(pending.current))
    }
  }
  /**
   * 编辑：先从宿主队列删掉，再把整份载荷覆盖回这个会话的草稿并聚焦输入框（不保留旧草稿）。
   * 宿主保存的附件副本（重启后才出现）不能再作为输入框附件发送，拉回时去掉并提示重新添加。
   */
  async function edit(item: QueuedMessage) {
    if (!(await app.sending.updateQueue(sessionId, item.id, 'remove'))) return
    const payload = cloneQueuedMessagePayload(item.payload),
      attachments = payload.attachments.filter((attachment) => !attachment.hostAttachment)
    app.workspace.updateLocal(sessionId, {
      draft: payload.editorContent,
      draftAttachments: attachments,
      draftReferences: payload.references,
      draftReviewComments: payload.reviewComments,
      // 载荷按正文里每次出现记 Skill，草稿只记一份。
      draftSkills: payload.skills.filter(
        (skill, index) => payload.skills.findIndex((other) => other.path === skill.path) === index,
      ),
    })
    app.threads.requestFocus(sessionId)
    // 附件未能拉回的提示走 page 模式。
    if (attachments.length < payload.attachments.length)
      app.foundation.notices.showNotice('error', t('chat.composer.queue.attachmentsNotRestored'), { page: true })
  }
  return (
    <section
      className={cn('flex min-h-0 flex-col overflow-hidden', className)}
      role="region"
      aria-label={t('chat.composer.queue.listLabel')}
    >
      {parked && (
        <header className="px-3 pb-1 pt-2">
          <p className={cn(STATUS_TITLE, 'min-w-0')}>
            {t('chat.composer.queue.parked')}
          </p>
        </header>
      )}
      <div
        ref={list}
        // 行与行之间不另加内边距：每项与状态卡其他行同高（composer-status.ts），并排时不显得更厚
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        role="list"
      >
        {items.map((item) => {
          const disabled = busy.has(item.id)
          return (
            <div key={item.id} className="relative" role="listitem">
              <QueuedMessageCard
                item={item}
                canSteer={steerable && !item.steering}
                busy={disabled}
                stopping={stopping}
                allowSideChat={!sideChat}
                canTransfer={app.sideChats.canTransferQueue(sessionId, item.id)}
                queueMode={queueMode}
                onRemove={() => void run(item.id, () => app.sending.updateQueue(sessionId, item.id, 'remove'))}
                onSteer={() => void run(item.id, () => app.sending.updateQueue(sessionId, item.id, 'steer'))}
                onSideChat={() => void run(item.id, () => app.sideChats.transferQueue(sessionId, item.id, item.payload))}
                onEdit={() => void run(item.id, () => edit(item))}
                onToggleQueueMode={() => app.workspace.setQueueMode(!queueMode)}
              />
            </div>
          )
        })}
      </div>
    </section>
  )
}

function QueuedMessageCard({
  item,
  canSteer,
  busy,
  stopping,
  allowSideChat,
  canTransfer,
  queueMode,
  onRemove,
  onSteer,
  onSideChat,
  onEdit,
  onToggleQueueMode,
}: {
  item: QueuedMessage
  canSteer: boolean
  busy: boolean
  stopping: boolean
  allowSideChat: boolean
  canTransfer: boolean
  queueMode: boolean
  onRemove(): void
  onSteer(): void
  onSideChat(): void
  onEdit(): void
  onToggleQueueMode(): void
}) {
  const { t } = useCoreMessages(),
    { payload } = item
  // 卡片只承担快速识别：硬换行后的正文仍完整留在载荷里，只显示第一行并加省略号。
  const content = payload.content.trim().replace(/\r\n?/gu, '\n'),
    preview = content.includes('\n') ? `${content.split('\n', 1)[0]!.trimEnd()}…` : content
  const summary = [
    payload.attachments.length && t('chat.composer.queue.attachmentCount', { count: payload.attachments.length }),
    payload.references.length && t('chat.composer.queue.referenceCount', { count: payload.references.length }),
    payload.reviewComments.length && t('chat.composer.queue.commentCount', { count: payload.reviewComments.length }),
    payload.skills.length && t('chat.composer.queue.skillCount', { count: payload.skills.length }),
  ].filter((part): part is string => !!part)
  return (
    <article className={cn('group relative z-0', STATUS_ROW)} data-queued-id={item.id}>
      {item.steering ? (
        <IconCornerDownRight className={STATUS_ICON} aria-hidden="true" />
      ) : (
        <IconStackPush className={STATUS_ICON} aria-hidden="true" />
      )}
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
        {item.steering && <span className={PILL}>{t('chat.composer.queue.steering')}</span>}
        {summary.map((part) => (
          <span key={part} className={PILL}>
            {part}
          </span>
        ))}
        {preview ? (
          <span className={cn('min-w-0 flex-1 truncate whitespace-nowrap text-xs leading-5 text-muted-foreground', summary.length && 'ml-1')}>
            {preview}
          </span>
        ) : (
          !summary.length && (
            <span className="truncate text-xs leading-5 text-muted-foreground/70">
              {t('chat.composer.queue.structuredMessage')}
            </span>
          )
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {canSteer && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="2xs"
                className="gap-1 px-2 font-normal text-muted-foreground hover:text-foreground"
                aria-label={t('chat.composer.queue.steer')}
                disabled={busy || stopping}
                onClick={onSteer}
              >
                <IconCornerDownRight className="size-3.5" />
                {t('chat.composer.queue.steer')}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{t('chat.composer.queue.steerDescription')}</TooltipContent>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-2xs"
              className="text-muted-foreground hover:text-foreground"
              aria-label={t('chat.composer.queue.remove')}
              disabled={busy}
              onClick={onRemove}
            >
              <IconTrash className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top">{t('chat.composer.queue.remove')}</TooltipContent>
        </Tooltip>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-2xs"
              className="text-muted-foreground hover:text-foreground"
              aria-label={t('chat.composer.queue.moreActions')}
              disabled={busy}
            >
              <IconDots className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="bottom" sideOffset={4} className="min-w-44 p-1">
            <DropdownMenuItem className="py-1 leading-5" onSelect={onEdit}>
              <IconPencil className="size-4" />
              {t('chat.composer.queue.edit')}
            </DropdownMenuItem>
            {allowSideChat && (
              <DropdownMenuItem className="py-1 leading-5" disabled={!canTransfer} onSelect={onSideChat}>
                <IconMessages className="size-4" />
                {t('chat.composer.queue.openInSideChat')}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator className="my-0.5" />
            <DropdownMenuItem className="py-1 leading-5" onSelect={onToggleQueueMode}>
              {queueMode ? <IconPlaylistX className="size-4" /> : <IconPlaylistAdd className="size-4" />}
              {t(queueMode ? 'chat.composer.queue.disableQueue' : 'chat.composer.queue.enableQueue')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </article>
  )
}
