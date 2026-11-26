import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { NO_MESSAGES } from '@/stores/react/session-messages'
import { IconPencil, IconArrowFork } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { getForkableAssistantMessageIds, showsMessageEdit } from '@/lib/chat-message-edit'
import { fileSelectionReferences, numberMessageAnnotations, otherNonMessageReferences } from '@/lib/chat-annotation'
import { appOnly } from '@/lib/session-app'
import type { EditState } from '@/stores/react/thread-ops'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { SkillPill } from './SkillPill'
import { MentionEditor } from './MentionEditor'
import { FileSelectionReferenceChip, MessageAnnotationChip, ReferencePill, ReviewCommentChip } from './ReferenceChips'

/** 悬停延迟对齐全局 TooltipProvider（400ms）；平时不挂载 Radix Tooltip 实例，减少长会话浮层状态机开销。 */
const TOOLTIP_DELAY_MS = 400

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
  const appReady = useStore(app.store, state => state.phase === 'ready')
  const eligible = useStore(app.workspace.store, state => {
    const session = state.sessions.get(sessionId)
    return !!session && (kind !== 'fork' || !session.ephemeralKind)
  })
  const workspaceReady = useStore(app.workspace.store, state => {
    const session = state.sessions.get(sessionId)
    return !!session && !session.pending && !session.archived && !appOnly(session) && !session.worktree?.handoff && !state.operatingSessionIds.has(sessionId)
  })
  // 只订阅影响禁用态的布尔标记，取消整库订阅：编辑草稿按键、批注切换均不唤醒操作按钮。
  const forking = useStore(app.threads.store, state => kind === 'fork' && !!state.forks.get(sessionId)?.busy)
  const threadBusy = useStore(app.threads.store, state => !!state.edits.get(sessionId)?.busy || !!state.forks.get(sessionId)?.busy)
  const editTargetId = useStore(app.threads.store, state => kind === 'edit' ? state.edits.get(sessionId)?.targetId : undefined)
  const chatBusy = useStore(app.chat.store, state => {
    const session = state.sessions.get(sessionId)
    return !!session?.running || !!session?.queue.running || !!session?.stopping
  })
  const sendingBusy = useStore(app.sending.store, () => app.sending.isOccupied(sessionId))
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timerRef.current), [])
  if (!eligible) return null
  const label = t('chat.message.'+(kind === 'edit' ? 'editMessage' : 'forkMessage')), Icon = kind === 'edit' ? IconPencil : IconArrowFork
  const sessionAvailable = appReady && workspaceReady && !threadBusy && !chatBusy && !sendingBusy
  // void editTargetId 仅用于追踪编辑分叉目标就绪变化
  void editTargetId
  const disabled = !sessionAvailable || (kind === 'fork' && hasTurnId !== undefined
    ? !hasTurnId
    : !(kind === 'edit' ? app.threads.canEdit(sessionId, messageId) : app.threads.canFork(sessionId, messageId)))
  // 分叉进行中、会话被占用（不可编辑或分叉）与常态各用一条提示文案。
  const hint = forking ? t('chat.message.forking') : disabled ? t('chat.message.sessionBusy') : kind === 'edit' ? t('common.edit') : label
  function hideTooltip() {
    clearTimeout(timerRef.current)
    timerRef.current = undefined
    setTooltipOpen(false)
  }
  function scheduleTooltip() {
    clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => { timerRef.current = undefined; setTooltipOpen(true) }, TOOLTIP_DELAY_MS)
  }
  return <span className="relative inline-flex" onPointerEnter={scheduleTooltip} onPointerLeave={hideTooltip} onPointerDown={hideTooltip}>
    <Button variant="ghost" size="icon-2xs" className="size-5 text-muted-foreground/80 disabled:opacity-40" aria-label={label} disabled={disabled}
      onFocus={event => { if (event.currentTarget.matches(':focus-visible') && !event.currentTarget.matches(':hover')) { clearTimeout(timerRef.current); setTooltipOpen(true) } }}
      onBlur={hideTooltip}
      onClick={() => {
        hideTooltip()
        if (kind === 'edit') app.threads.beginEdit(sessionId, messageId)
        else void app.threads.forkFromMessage(sessionId, messageId)
      }}><Icon className="size-3.5" aria-hidden="true" /></Button>
    {tooltipOpen && <Tooltip open onOpenChange={open => { if (!open) hideTooltip() }}>
      <TooltipTrigger asChild><span aria-hidden="true" className="pointer-events-none absolute inset-0" /></TooltipTrigger>
      <TooltipContent side="top">{hint}</TooltipContent>
    </Tooltip>}
  </span>
})

/**
 * 编辑内容归独立草稿，历史附件只读、显示在卡片上方（由 Message 渲染）；接替失败后的重试仍使用同一目标。
 * 引用与审阅评论用输入框同一组芯片：可删除，编号批注经评论卡编辑。
 * 输入区用插件 mention 编辑器：回车换行，Mod+Enter 提交，Esc 取消（联想开着时这些键由编辑器自己消费）。
 */
export function MessageEditCard({ edit: providedEdit, sessionId, cwd }: { edit?: EditState; sessionId: string; cwd?: string }) {
  const app = useApplication(), { t } = useCoreMessages()
  const storeEdit = useStore(app.threads.store, state => state.edits.get(sessionId) ?? [...state.edits.values()].find(item => item.targetId === sessionId))
  const edit = providedEdit ?? storeEdit
  const sourceId = edit?.sourceId ?? sessionId
  useStore(app.workspace.store, state => state.operatingSessionIds.has(sessionId))
  useStore(app.chat.store, state => state.sessions.get(sessionId))
  useStore(app.sending.store, state => state.sessions.get(sessionId))
  // 接替完成前能否提交看旧会话，卡片可能已经在目标上，旧会话的变化也要刷新按钮。
  useStore(app.workspace.store, state => state.operatingSessionIds.has(sourceId))
  useStore(app.chat.store, state => state.sessions.get(sourceId))
  useStore(app.sending.store, state => state.sessions.get(sourceId))
  useStore(app.browserTools.store, state => state.executorReady)
  useStore(app.chat.store, state => state.followingEnabled)
  const draftReferences = edit?.draft.references
  const references = useMemo(() => {
    const list = draftReferences ?? []
    return { annotations: numberMessageAnnotations(list), files: fileSelectionReferences(list), others: otherNonMessageReferences(list) }
  }, [draftReferences])
  if (!edit) return null
  const { draft } = edit, target = app.threads, payload = !!(draft.content.trim() || edit.message.attachments?.length || draft.references.length || draft.reviewComments.length || draft.skills.length)
  const remove = (ids: readonly string[]) => target.removeReferences(sessionId, [...ids])
  return <section data-message-edit={edit.message.id} aria-label={t('chat.message.editMessage')} className="w-full rounded-surface border border-border/70 bg-background">
    {/* 内边距分在各行，输入区自带 px-3.5 pt-3 pb-1。 */}
    {!!draft.skills.length && <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-2.5">{draft.skills.map(skill => <SkillPill key={skill.id} skill={skill} />)}</div>}
    {!!(draft.reviewComments.length || draft.references.length) && <div className="flex flex-wrap items-center gap-1.5 px-3.5 pt-2.5 pb-0.5">
      {!!draft.reviewComments.length && <ReviewCommentChip comments={draft.reviewComments} cwd={cwd} sessionId={sessionId} onRemove={ids => target.update(sessionId, { reviewComments: draft.reviewComments.filter(item => !ids.includes(item.id)) })} />}
      {!!references.annotations.length && <MessageAnnotationChip annotations={references.annotations} onRemove={remove} onEdit={id => target.editAnnotation(sessionId, id)} />}
      {!!references.files.length && <FileSelectionReferenceChip references={references.files} onRemove={remove} />}
      {references.others.map(reference => <ReferencePill key={reference.id} reference={reference} onRemove={id => remove([id])} />)}
    </div>}
    <MentionEditor value={draft.content} onChange={content => target.update(sessionId, { content })} disabled={edit.busy} autoFocus cwd={cwd} onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); if (!edit.busy) target.cancel(sessionId); return }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); if (payload) void target.submitEditing(sessionId) }
    }} />
    <div className="flex min-h-8 items-center justify-end gap-2 px-3 pb-2 pt-0.5"><Button variant="ghost" size="2xs" disabled={edit.busy} onClick={() => target.cancel(sessionId)}>{t('common.cancel')}</Button><Button size="2xs" disabled={edit.busy || !payload || !target.canSubmit(sessionId)} onClick={() => { void target.submitEditing(sessionId) }}>{t(edit.busy ? 'chat.message.processing' : 'chat.message.send')}</Button></div>
  </section>
}
