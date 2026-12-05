import { useEffect, useState } from 'react'
import { useStore } from 'zustand'
import { IconArrowFork, IconChevronDown, IconClock, IconLoader2, IconRefresh } from '@tabler/icons-react'
import type { Message } from '@/types'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Button } from '@ftai/design-system'

/**
 * 系统记录卡：定时任务提醒与 worktree 创建/清理等旧式记录共用一个外壳。子 agent 的回报与结束
 * 不走这里，是轨迹里的一步（SubAgent.tsx 的 SubAgentNote）。定时任务的标题按当前语言现算、正文是原文；其余记录约定首行为标题、其后为日志正文。
 */
export function SystemNote({ message }: { message: Message }) {
  const app = useApplication(), { t } = useCoreMessages(), [open, setOpen] = useState(false)
  const note = message.systemNote
  const schedule = note?.kind === 'schedule' ? note : undefined
  const schedules = useStore(app.content.store, state => state.schedules)
  useEffect(() => { if (schedule) void app.content.ensureSchedules() }, [app, schedule])
  // 只有会话当前那次创建失败对应的记录才带重试；重试进行中沿用发送准备态。
  const failure = useStore(app.workspace.store, state => note?.kind === 'worktreeCreateFailed' && state.sessions.get(message.sessionId)?.worktreeCreationFailure?.noteMessageId === message.id)
  const retrying = useStore(app.sending.store, state => failure && !!state.sessions.get(message.sessionId)?.preparing)
  let title: string, body: string
  if (schedule) {
    // 任务已删除时只写「定时任务」。
    const names = schedule.scheduleIds.flatMap(id => schedules.find(entry => entry.id === id)?.title ?? [])
    title = names.length ? t('automations.chatNote.title', { name: names.join(t('automations.notices.nameSeparator')) }) : t('automations.chatNote.unnamed')
    body = message.content
  } else {
    const index = message.content.indexOf('\n')
    title = index === -1 ? message.content : message.content.slice(0, index)
    body = index === -1 ? '' : message.content.slice(index + 1)
  }
  const Icon = schedule ? IconClock : IconArrowFork
  return <article data-message-id={message.id} className="pb-2 pt-3">
    <button type="button" className="soft-ring flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:soft-ring-active" aria-expanded={body ? open : undefined} onClick={() => setOpen(!open)}>
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span>{title}</span>
      {body && <IconChevronDown className={'size-3 shrink-0 '+(open ? '' : '-rotate-90')} aria-hidden="true" />}
    </button>
    {open && body && <div className={'surface-card mt-2 rounded-surface px-3 py-2.5 text-xs leading-5 '+(note?.kind === 'worktreeCreateFailed' ? 'text-destructive' : 'text-muted-foreground')}>
      {/* 定时任务的指令是自然语言，worktree 记录是日志。 */}
      <div className={'whitespace-pre-wrap '+(schedule ? '' : 'font-mono')}>{body}</div>
      {failure && <Button type="button" variant="outline" size="md" className="mt-2 gap-1.5 font-sans" disabled={retrying} aria-label={t('worktree.retryCreation')} onClick={() => { if (!retrying) void app.sending.retryWorktree(message.sessionId) }}>
        {retrying ? <IconLoader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <IconRefresh className="size-3.5" aria-hidden="true" />}
        {t(retrying ? 'worktree.retryingCreation' : 'common.retry')}
      </Button>}
    </div>}
  </article>
}
