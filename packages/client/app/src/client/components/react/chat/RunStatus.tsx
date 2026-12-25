import { useStore } from 'zustand'
import { IconArrowsExchange, IconListCheck, IconCircle, IconCircleDot, IconCircleCheck } from '@tabler/icons-react'
import type { ChatTodo } from '@/types'
import { orchestratorModelName } from '@/lib/model-selection'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSessionModel } from '@/composables/react/useSession'
import { cn } from '@/lib/utils'
import { useHostedChatExtras } from './hosted-chat-extras'
import { STATUS_DETAIL, STATUS_DIVIDED, STATUS_ICON, STATUS_ROW, STATUS_TITLE, StatusItem } from './StatusItem'

const TODO_STATUS = {
  completed: { Glyph: IconCircleCheck, glyph: 'text-success', text: 'text-muted-foreground line-through' },
  inProgress: { Glyph: IconCircleDot, glyph: 'text-primary', text: 'text-foreground' },
  pending: { Glyph: IconCircle, glyph: '', text: 'text-muted-foreground' },
} as const satisfies Record<ChatTodo['status'], { Glyph: typeof IconCircle; glyph: string; text: string }>

export function TodoChecklist({ todos }: { todos: readonly ChatTodo[] }) {
  const { t } = useCoreMessages()
  return <ul className="flex min-w-0 flex-col gap-0.5">{todos.map((todo, index) => {
    const { Glyph, glyph, text } = TODO_STATUS[todo.status]
    return <li key={index} className={'flex min-w-0 items-start gap-2 '+text}>
      <Glyph className={'h-4 w-3.5 shrink-0 '+glyph} aria-hidden="true" />
      <span className="sr-only">{t('chat.todo.status.'+todo.status)}</span><span className="min-w-0 flex-1 wrap-anywhere">{todo.content}</span>
    </li>
  })}</ul>
}

/**
 * 待办清单，收起时显示正在做的一件。托管视图给了自己的状态行（如主动助理工单做好了什么与回复选项）就换成它：
 * 轮次结束后清单还留着全勾的一份，两行说的是同一件事。
 */
export function TodoStatus({ sessionId }: { sessionId: string }) {
  const { chat } = useApplication(), { t, n } = useCoreMessages()
  const todos = useStore(chat.store, state => state.sessions.get(sessionId)?.todos), hosted = useHostedChatExtras(sessionId)?.status
  if (hosted) return <div className={cn(STATUS_DIVIDED, 'flex min-h-0 flex-col')}>{hosted}</div>
  if (!todos?.length) return null
  return <StatusItem
    label={t('chat.todo.title')}
    icon={<IconListCheck className={STATUS_ICON} aria-hidden="true" />}
    title={t('chat.todo.title')}
    summary={todos.find(todo => todo.status === 'inProgress')?.content}
    meta={t('chat.todo.progress', { done: n(todos.filter(todo => todo.status === 'completed').length), total: n(todos.length) })}
    bodyClassName="px-3 pb-2 text-xs"
  >
    <TodoChecklist todos={todos} />
  </StatusItem>
}

/** Orchestrator 会话运行中的一行：这一轮是规划还是执行，以及实际在跑的模型。 */
export function OrchestratorStatus({ sessionId }: { sessionId: string }) {
  const { chat } = useApplication(), { t } = useCoreMessages()
  const phase = useStore(chat.store, state => {
    const session = state.sessions.get(sessionId)
    return session?.running && session.operation !== 'compaction' ? session.orchestratorPhase : undefined
  })
  const { provider, model } = useSessionModel(sessionId)
  if (!phase || !provider || !model?.orchestrator) return null
  return <section aria-label={t('chat.orchestrator.status.title')} className={cn(STATUS_DIVIDED, STATUS_ROW, 'box-content')} role="status">
    <IconArrowsExchange className={STATUS_ICON} aria-hidden="true" />
    <span className={STATUS_TITLE}>{t('chat.orchestrator.status.title')}</span>
    <span className={STATUS_DETAIL}>{t('chat.orchestrator.status.'+phase, { model: orchestratorModelName(provider, model.orchestrator, phase) })}</span>
  </section>
}
