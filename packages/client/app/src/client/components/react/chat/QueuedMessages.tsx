import { useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { IconClock } from '@tabler/icons-react'
import type { Message as ChatMessage } from '@/types'
import { cloneQueuedMessagePayload, type QueuedMessage } from '@/lib/message-queue'
import type { ReactApplication } from '@/stores/react/application'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { cn } from '@/lib/utils'
import { Button } from '../ui/Button'
import { Message } from './Message'
import { STATUS_ICON, STATUS_ROW } from './composer-status'

const PILL = 'shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-2xs leading-4 text-muted-foreground'
/** 行尾操作平时不显示、仍占着位置，悬停这一行或行内有键盘焦点时出现；操作进行中一直显示。 */
const REVEAL = 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'
const NO_UNREAD: readonly QueuedMessage[] = []

/**
 * 撤回：从宿主队列撤下，把整份输入接回输入框并聚焦。输入框已有草稿时接在后面，不覆盖用户正在写的内容。
 * 宿主保存的附件副本（重启后才出现）不能再作为输入框附件发送，接回时去掉并提示重新添加。
 */
async function withdraw(app: ReactApplication, t: ReturnType<typeof useCoreMessages>['t'], sessionId: string, item: QueuedMessage) {
  if (!(await app.sending.updateQueue(sessionId, item.id, 'remove'))) return
  const payload = cloneQueuedMessagePayload(item.payload), draft = app.workspace.drafts.get(sessionId)
  const attachments = payload.attachments.filter((attachment) => !attachment.hostAttachment)
  // 载荷按正文里每次出现记 Skill，草稿只记一份。
  const skills = [...(draft.draftSkills ?? []), ...payload.skills]
  app.workspace.updateLocal(sessionId, {
    draft: draft.draft?.trim() ? `${draft.draft}\n${payload.editorContent}` : payload.editorContent,
    draftAttachments: [...(draft.draftAttachments ?? []), ...attachments],
    draftReferences: [...(draft.draftReferences ?? []), ...payload.references],
    draftReviewComments: [...(draft.draftReviewComments ?? []), ...payload.reviewComments],
    draftSkills: skills.filter((skill, index) => skills.findIndex((other) => other.path === skill.path) === index),
  })
  app.threads.requestFocus(sessionId)
  if (attachments.length < payload.attachments.length)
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
export function QueuedMessageList({ sessionId, items, running, className }: {
  sessionId: string
  /** 排队的消息（不含插话，插话画在对话末尾）。 */
  items: readonly QueuedMessage[]
  /** 宿主在运行（压缩也算）：排队的可以插话；不在运行时它们停着，可以直接发送。 */
  running: boolean
  className?: string
}) {
  const app = useApplication(), { t } = useCoreMessages()
  const stopping = useStore(app.chat.store, (state) => !!state.sessions.get(sessionId)?.stopping)
  const { busy, run } = useItemActions()
  return (
    <section className={cn('flex min-h-0 flex-col overflow-hidden', className)} role="region" aria-label={t('chat.composer.queue.listLabel')}>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" role="list">
        {items.map((item) => {
          const disabled = busy.has(item.id)
          return (
            <article key={item.id} role="listitem" className={cn('group', STATUS_ROW)} data-queued-id={item.id}>
              <IconClock className={STATUS_ICON} aria-hidden="true" />
              <QueuedPreview item={item} />
              <div className={cn('flex shrink-0 items-center gap-0.5', !disabled && REVEAL)}>
                <Button
                  variant="ghost"
                  size="2xs"
                  className="px-2 font-normal text-muted-foreground hover:text-foreground"
                  disabled={disabled || stopping}
                  onClick={() => void run(item.id, () => app.sending.updateQueue(sessionId, item.id, 'steer'))}
                >
                  {t(running ? 'chat.composer.queue.steer' : 'chat.composer.queue.send')}
                </Button>
                <Button
                  variant="ghost"
                  size="2xs"
                  className="px-2 font-normal text-muted-foreground hover:text-foreground"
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
      {summary.map((part) => <span key={part} className={PILL}>{part}</span>)}
      {preview
        ? <span className={cn('min-w-0 flex-1 truncate whitespace-nowrap text-xs leading-5 text-muted-foreground', summary.length && 'ml-1')}>{preview}</span>
        : !summary.length && <span className="truncate text-xs leading-5 text-muted-foreground/70">{t('chat.composer.queue.structuredMessage')}</span>}
    </div>
  )
}

/**
 * 对话末尾模型还没读到的插话：插话一点下去就算发出，用户气泡立即出现在这里，下方标「未读」；模型读到时（宿主把它写进对话）
 * 换成对话里的正式气泡，位置不变。工具在跑时会多等一会儿，悬停可以撤回。
 */
export function UnreadMessages({ sessionId, cwd }: { sessionId: string; cwd?: string }) {
  const app = useApplication(), { t } = useCoreMessages()
  const unread = useStore(app.chat.store, (state) => state.sessions.get(sessionId)?.unread ?? NO_UNREAD)
  const { busy, run } = useItemActions()
  return unread.map((item) => {
    const message: ChatMessage = {
      id: `unread:${item.id}`, sessionId, role: 'user', status: 'done', createdAt: 0,
      content: item.payload.content.trim(), attachments: item.payload.attachments, references: item.payload.references,
      reviewComments: item.payload.reviewComments, skills: item.payload.skills,
    }
    const disabled = busy.has(item.id)
    return (
      <div key={item.id} className="group pt-2.5 pb-0.5" data-unread-id={item.id}>
        <Message entry={{ message, turnContinues: false }} cwd={cwd} embedded />
        <div className="flex items-center justify-end gap-1 text-2xs text-muted-foreground">
          <Button
            variant="ghost"
            size="3xs"
            className={cn('font-normal text-muted-foreground hover:text-foreground', !disabled && REVEAL)}
            disabled={disabled}
            onClick={() => void run(item.id, () => withdraw(app, t, sessionId, item))}
          >
            {t('chat.composer.queue.withdraw')}
          </Button>
          <span role="status">{t('chat.composer.queue.unread')}</span>
        </div>
      </div>
    )
  })
}
