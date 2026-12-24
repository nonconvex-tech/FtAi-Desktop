import { memo, useRef, useSyncExternalStore } from 'react'
import { useStore } from 'zustand'
import { NO_MESSAGES } from '@/stores/react/session-messages'
import { IconPencil, IconArrowFork } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSuggestions } from '@/composables/react/useSuggestions'
import { getForkableAssistantMessageIds, showsMessageEdit } from '@/lib/chat-message-edit'
import { hasInput } from '@/lib/input-draft'
import { onRemoteDevice } from '@/lib/session-location'
import { cn } from '@/lib/utils'
import type { EditState } from '@/stores/react/thread-ops'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { DraftReferences } from './DraftChips'
import { DraftEditor, type DraftEditorHandle } from './DraftEditor'
import { PluginMenu } from './MentionMenu'

interface MessageActionProps {
  sessionId: string
  messageId: string
  kind: 'edit' | 'fork'
  /** 由 MessageList 统一在列表级计算后传入；缺省时（如单条 Message 独立挂载）退回按消息订阅计算。 */
  shown?: boolean
  hasTurnId?: boolean
}

export const MessageAction = memo(function MessageAction({ sessionId, messageId, kind, shown, hasTurnId }: MessageActionProps) {
  if (shown === false) return null
  if (shown === true) return <MessageActionButton sessionId={sessionId} messageId={messageId} kind={kind} hasTurnId={hasTurnId} />
  return <FallbackMessageAction sessionId={sessionId} messageId={messageId} kind={kind} hasTurnId={hasTurnId} />
})

function FallbackMessageAction({ sessionId, messageId, kind, hasTurnId }: Omit<MessageActionProps, 'shown'>) {
  const app = useApplication()
  const shown = useStore(app.workspace.messages.store, state => {
    const messages = state.messages.get(sessionId) ?? NO_MESSAGES
    return kind === 'edit' ? showsMessageEdit(messages, messageId) : getForkableAssistantMessageIds(messages).has(messageId)
  })
  if (!shown) return null
  return <MessageActionButton sessionId={sessionId} messageId={messageId} kind={kind} hasTurnId={hasTurnId} />
}

const MessageActionButton = memo(function MessageActionButton({ sessionId, messageId, kind, hasTurnId }: Omit<MessageActionProps, 'shown'>) {
  const app = useApplication(), { t } = useCoreMessages()
  const eligible = useStore(app.workspace.store, state => {
    const session = state.sessions.get(sessionId)
    return !!session && (kind !== 'fork' || !session.ephemeralKind)
  })
  // 每条回答都有一个分叉按钮：能不能分叉只看会话此刻闲不闲，这条有没有轮次由消息列表算好传入，不逐条扫消息。
  const usable = useSyncExternalStore(app.threads.onAvailabilityChange, () => kind === 'edit' ? app.threads.canEdit(sessionId, messageId)
    : hasTurnId === undefined ? app.threads.canFork(sessionId, messageId) : hasTurnId && app.threads.available(sessionId))
  const forking = useStore(app.threads.store, state => kind === 'fork' && !!state.forks.get(sessionId)?.busy)
  if (!eligible) return null
  const label = t('chat.message.'+(kind === 'edit' ? 'editMessage' : 'forkMessage')), Icon = kind === 'edit' ? IconPencil : IconArrowFork
  const disabled = !usable
  // 分叉进行中、会话被占用（不可编辑或分叉）与常态各用一条提示文案。
  const hint = forking ? t('chat.message.forking') : disabled ? t('chat.message.sessionBusy') : kind === 'edit' ? t('common.edit') : label
  // 禁用的按钮收不到指针事件，提示挂在外层 span 上，才能解释为什么不可用。
  return <Tooltip>
    <TooltipTrigger asChild>
      <span className="inline-flex">
        <Button variant="ghost" size="icon-xs" aria-label={label} disabled={disabled}
          onClick={() => {
            if (kind === 'edit') app.threads.beginEdit(sessionId, messageId)
            else void app.threads.forkFromMessage(sessionId, messageId)
          }}><Icon aria-hidden="true" /></Button>
      </span>
    </TooltipTrigger>
    <TooltipContent side="top">{hint}</TooltipContent>
  </Tooltip>
})

const MENTION = ['mention'] as const, NO_MENU = [] as const

/** 正在编辑的已发消息；没有在编辑时不显示。 */
export function MessageEditCard({ edit: providedEdit, sessionId, cwd }: { edit?: EditState; sessionId: string; cwd?: string }) {
  const app = useApplication()
  const storeEdit = useStore(app.threads.store, () => app.threads.editFor(sessionId))
  const edit = providedEdit ?? storeEdit
  return edit && <EditCard edit={edit} sessionId={sessionId} cwd={cwd} />
}

/**
 * 编辑内容归独立草稿，历史附件只读、显示在卡片上方（由 Message 渲染）；接替失败后的重试仍使用同一目标。
 * 引用与审阅评论用输入框同一组芯片：可删除，编号批注经评论卡编辑。
 * 回车换行，Mod+Enter 提交，Esc 取消；联想开着时这些键先归菜单。
 */
function EditCard({ edit, sessionId, cwd }: { edit: EditState; sessionId: string; cwd?: string }) {
  const { threads, workspace } = useApplication(), { t } = useCoreMessages()
  const canSubmit = useSyncExternalStore(threads.onAvailabilityChange, () => threads.canSubmit(sessionId))
  const remote = useStore(workspace.store, state => onRemoteDevice(state.sessions.get(sessionId)))
  const card = useRef<HTMLElement>(null), editor = useRef<DraftEditorHandle>(null)
  // 这里只能提能力包，而远程设备上的对话用不了本机的能力包，不开菜单
  const suggestions = useSuggestions(threads, sessionId, editor, remote ? NO_MENU : MENTION)
  const { draft, busy } = edit, payload = hasInput(draft) || !!edit.message.attachments?.length
  function keydown(event: KeyboardEvent) {
    if (suggestions.keydown(event)) return true
    if (event.key === 'Escape') { if (!busy) threads.cancel(sessionId); return true }
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return false
    if (payload) void threads.submitEditing(sessionId)
    return true
  }
  return <section ref={card} data-message-edit={edit.message.id} aria-label={t('chat.message.editMessage')} className="w-full rounded-surface border border-border bg-background">
    {/* 内边距分在各行，编辑区自带 px-3.5 pt-3 pb-1。 */}
    <DraftReferences className="px-3.5" input={threads} draft={draft} sessionId={sessionId} cwd={cwd} />
    <DraftEditor ref={editor} input={threads} sessionId={sessionId} label={t('chat.message.editMessage')} attributes={suggestions.attributes}
      className={cn('max-h-60 min-h-14 [--draft-editor-inset:0.875rem]', busy && 'opacity-60')} disabled={busy} autoFocus="always" cwd={cwd}
      onKeyDown={keydown} onCaret={suggestions.sync} />
    {suggestions.trigger && <PluginMenu suggestions={suggestions} trigger={suggestions.trigger} anchor={card} />}
    <div className="flex min-h-8 items-center justify-end gap-2 px-3 pb-2 pt-0.5"><Button variant="ghost" size="sm" disabled={busy} onClick={() => threads.cancel(sessionId)}>{t('common.cancel')}</Button><Button size="sm" disabled={busy || !payload || !canSubmit} onClick={() => { void threads.submitEditing(sessionId) }}>{t(busy ? 'chat.message.processing' : 'chat.message.send')}</Button></div>
  </section>
}
