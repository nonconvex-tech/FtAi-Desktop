import { useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { IconClock } from '@tabler/icons-react'
import type { Message as ChatMessage } from '@/types'
import type { QueuedMessage } from '@/lib/message-queue'
import type { ReactApplication } from '@/stores/react/application'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { cn } from '@/lib/utils'
import { Badge } from '../ui/Badge'
import { Button } from '../ui/Button'
import { Message } from './Message'
import { STATUS_ICON, STATUS_ROW, STATUS_SECTION } from './StatusItem'

/** 行尾操作平时不显示、仍占着位置，悬停这一行或行内有键盘焦点时出现；操作进行中一直显示。 */
const REVEAL = 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'
const EMPTY: readonly QueuedMessage[] = []

/** 撤回：从宿主队列撤下，接回输入框并聚焦；宿主保存的附件副本接不回来，提示重新添加。 */
async function withdraw(app: ReactApplication, t: ReturnType<typeof useCoreMessages>['t'], sessionId: string, item: QueuedMessage) {
  if (!(await app.sending.updateQueue(sessionId, item.id, 'remove'))) return
  app.composer.putBack(sessionId, item.payload)
  app.threads.requestFocus(sessionId)
  if (item.payload.attachments.some((attachment) => attachment.hostAttachment))
    app.foundation.notices.showNotice('error', t('chat.composer.queue.attachmentsNotRestored'), { page: true })
}

/** 对一条做一次操作；同一条同时只做一次（同步登记，连点两次在重渲染前也只执行一次）。 */
function useItemActions() {
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const pending = useRef(new Set<string>()), live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])
  async function run(id: string, action: () => Promise<unknown>) {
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
  return { busy, run }
}

/**
 * 状态卡里排队的消息：等这一轮正常跑完再发。每行只有正文；悬停出现两个操作。
 * - 运行中「插话」：马上交给模型，这一条随即离开排队，画到对话末尾标「未读」。
 * - 停着（停止或重启后）「发送」：直接作为新的一轮发出。
 * - 「撤回」：文字回到输入框。
 */
export function QueuedMessages({ sessionId }: { sessionId: string }) {
  const app = useApplication(), { t } = useCoreMessages()
  // 插话画在对话末尾（未读），不列在这里
  const items = useStore(app.chat.store, useShallow((state) => state.sessions.get(sessionId)?.queue.items.filter((item) => !item.steering) ?? EMPTY)),
    // 宿主在运行（压缩也算）：排队的可以插话；不在运行时它们停着，可以直接发送
    running = useStore(app.chat.store, (state) => {
      const session = state.sessions.get(sessionId)
      return !!(session?.queue.running || session?.running)
    }),
    stopping = useStore(app.chat.store, (state) => !!state.sessions.get(sessionId)?.stopping)
  const { busy, run } = useItemActions()
  if (!items.length) return null
  return (
    <section className={STATUS_SECTION} role="region" aria-label={t('chat.composer.queue.listLabel')}>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" role="list">
        {items.map((item) => {
          const disabled = busy.has(item.id)
          return (
            <article key={item.id} role="listitem" className={cn('group', STATUS_ROW)} data-queued-id={item.id}>
              <IconClock className={STATUS_ICON} aria-hidden="true" />
              <QueuedPreview item={item} />
              {/* 行尾操作和输入框工具条一样整体用次级色，悬停按钮时回到正文色。 */}
              <div className={cn('flex shrink-0 items-center gap-0.5 text-muted-foreground', !disabled && REVEAL)}>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled || stopping}
                  onClick={() => void run(item.id, () => app.sending.updateQueue(sessionId, item.id, 'steer'))}
                >
                  {t(running ? 'chat.composer.queue.steer' : 'chat.composer.queue.send')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  onClick={() => void run(item.id, () => withdraw(app, t, sessionId, item))}
                >
                  {t('chat.composer.queue.withdraw')}
                </Button>
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}

/** 单行预览：附件等结构化内容先以数量胶囊列出，正文只取第一行。 */
function QueuedPreview({ item }: { item: QueuedMessage }) {
  const { t } = useCoreMessages(), { payload } = item
  const content = payload.content.trim().replace(/\r\n?/gu, '\n'),
    preview = content.includes('\n') ? `${content.split('\n', 1)[0]!.trimEnd()}…` : content
  const summary = [
    payload.attachments.length && t('chat.composer.queue.attachmentCount', { count: payload.attachments.length }),
    payload.references.length && t('chat.composer.queue.referenceCount', { count: payload.references.length }),
    payload.reviewComments.length && t('chat.composer.queue.commentCount', { count: payload.reviewComments.length }),
    payload.skills.length && t('chat.composer.queue.skillCount', { count: payload.skills.length }),
  ].filter((part): part is string => !!part)
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
      {summary.map((part) => <Badge key={part}>{part}</Badge>)}
      {preview
        ? <span className={cn('min-w-0 flex-1 truncate text-xs leading-5 text-muted-foreground', summary.length && 'ml-1')}>{preview}</span>
        : !summary.length && <span className="truncate text-xs leading-5 text-tertiary">{t('chat.composer.queue.structuredMessage')}</span>}
    </div>
  )
}

/** 已取走的插话排在仍未读的前面。正文原地保留，只有还在队列里的才显示未读和撤回。 */
export function PendingSteers({ sessionId, cwd }: { sessionId: string; cwd?: string }) {
  const app = useApplication(), { t } = useCoreMessages()
  const claimed = useStore(app.chat.store, state => state.sessions.get(sessionId)?.claimed ?? EMPTY)
  const unread = useStore(app.chat.store, state => state.sessions.get(sessionId)?.unread ?? EMPTY)
  const { busy, run } = useItemActions()
  return [...claimed, ...unread].map((item, index) => {
    const message: ChatMessage = {
      id: `unread:${item.id}`, sessionId, role: 'user', status: 'done', createdAt: 0,
      content: item.payload.content.trim(), attachments: item.payload.attachments, references: item.payload.references,
      reviewComments: item.payload.reviewComments, skills: item.payload.skills,
    }
    const queued = index >= claimed.length, disabled = busy.has(item.id)
    return (
      <div key={item.id} className="group pt-2.5 pb-0.5" data-unread-id={queued ? item.id : undefined}>
        <Message entry={{ message, turnContinues: false }} cwd={cwd} embedded />
        {queued && <div className="flex items-center justify-end gap-1 text-xs text-muted-foreground">
          <Button
            variant="ghost"
            size="xs"
            className={cn(!disabled && REVEAL)}
            disabled={disabled}
            onClick={() => void run(item.id, () => withdraw(app, t, sessionId, item))}
          >
            {t('chat.composer.queue.withdraw')}
          </Button>
          <span role="status">{t('chat.composer.queue.unread')}</span>
        </div>}
      </div>
    )
  })
}
