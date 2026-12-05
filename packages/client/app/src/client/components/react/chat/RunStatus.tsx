import { useRef, useState } from 'react'
import { useStore } from 'zustand'
import { IconArrowsExchange, IconTarget, IconPencil, IconPlayerPause, IconPlayerPlay, IconTrash, IconLoader2, IconListCheck, IconChevronDown, IconCircle, IconCircleDot, IconCircleCheck } from '@tabler/icons-react'
import type { ChatGoal, ChatTodo } from '@/types'
import { composerVisibleGoal, goalDisplayStatus, goalToggleAction, goalVisibleRounds } from '@/lib/chat-goal'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Button, IconButton } from '@ftai/design-system'
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/Tooltip'
import { Input } from '../ui/Input'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '../ui/Dialog'
import type { GoalAction } from '@/stores/react/sending'
import { cn } from '@ftai/design-system'
import { STATUS_CHEVRON, STATUS_DETAIL, STATUS_ICON, STATUS_META, STATUS_ROW, STATUS_ROW_BUTTON, STATUS_TITLE } from './composer-status'

export function TodoChecklist({ todos }: { todos: readonly ChatTodo[] }) {
  const { t } = useCoreMessages()
  return <ul className="flex min-w-0 flex-col gap-0.5">{todos.map((todo, index) => {
    const Glyph = todo.status === 'completed' ? IconCircleCheck : todo.status === 'inProgress' ? IconCircleDot : IconCircle
    return <li key={index} className={'flex min-w-0 items-start gap-2 '+(todo.status === 'inProgress' ? 'text-foreground' : 'text-muted-foreground')}>
      <Glyph className={'h-[1lh] w-3.5 shrink-0 '+(todo.status === 'completed' ? 'text-success' : todo.status === 'inProgress' ? 'text-link' : '')} aria-hidden="true" />
      <span className="sr-only">{t('chat.todo.status.'+todo.status)}</span><span className={'min-w-0 flex-1 wrap-anywhere '+(todo.status === 'completed' ? 'line-through' : '')}>{todo.content}</span>
    </li>
  })}</ul>
}

export function TodoStatus({ todos }: { todos: readonly ChatTodo[] }) {
  const { t, n } = useCoreMessages(), [expanded, setExpanded] = useState(false)
  const current = todos.find(todo => todo.status === 'inProgress')?.content
  return <section aria-label={t('chat.todo.title')} className="flex min-h-0 flex-col">
    <button type="button" className={cn(STATUS_ROW, STATUS_ROW_BUTTON)} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <IconListCheck className={STATUS_ICON} aria-hidden="true" /><span className="flex min-w-0 flex-1 items-baseline gap-1.5"><span className={STATUS_TITLE}>{t('chat.todo.title')}</span>{!expanded && current && <span className={cn(STATUS_DETAIL, 'flex-1')}>{current}</span>}</span>
      <span className={STATUS_META}>{t('chat.todo.progress', { done: n(todos.filter(todo => todo.status === 'completed').length), total: n(todos.length) })}</span><IconChevronDown className={cn(STATUS_CHEVRON, expanded && 'rotate-180')} aria-hidden="true" />
    </button>
    {/* 高度上限由输入框上方状态卡外壳的 max-h-60 统一裁切。 */}
    {expanded && <div className="min-h-0 overflow-y-auto overscroll-contain px-3 pb-2 text-xs"><TodoChecklist todos={todos} /></div>}
  </section>
}

/** Orchestrator 会话运行中的一行：这一轮是规划还是执行，以及实际在跑的模型。 */
export function OrchestratorStatus({ phase, model }: { phase: 'planning' | 'executing'; model: string }) {
  const { t } = useCoreMessages()
  return <section aria-label={t('chat.orchestrator.status.title')} className={STATUS_ROW} role="status">
    <IconArrowsExchange className={STATUS_ICON} aria-hidden="true" />
    <span className={STATUS_TITLE}>{t('chat.orchestrator.status.title')}</span>
    <span className={STATUS_DETAIL}>{t('chat.orchestrator.status.'+phase, { model })}</span>
  </section>
}

export function GoalStatus({ sessionId }: { sessionId: string }) {
  const app = useApplication(), { t, n } = useCoreMessages()
  const goal = composerVisibleGoal(useStore(app.goals.store, state => state.goals.get(sessionId)))
  const sending = useStore(app.sending.store, state => state.sessions.get(sessionId))
  const [expanded, setExpanded] = useState(false)
  const [dialog, setDialog] = useState<{ action: 'edit' | 'clear'; goal: ChatGoal } | null>(null)
  if (!goal) return null
  // 只在目标动作进行中禁用，发送准备阶段按钮仍可点。
  const busy = !!sending?.goalAction, toggle = goalToggleAction(goal)
  const rounds = goalVisibleRounds(goal.roundsStarted)
  const action = (expected: ChatGoal, kind: GoalAction, value?: string) => { void app.sending.changeGoal(sessionId, expected, kind, value) }
  return <section aria-label={t('chat.goal.label')} aria-busy={busy}>
    {/* 左内边距放在展开按钮内，保证焦点环几何与上方待办行一致；外层不加 min-h-0，避免待办展开时压缩 Goal 行。 */}
    <div className="flex h-7 shrink-0 items-center gap-1 pr-3">
      {/* 点击左侧目标区域可展开/收起完整目标说明，右侧操作按钮保持独立兄弟节点避免嵌套 button。 */}
      <button type="button" className="soft-ring flex h-full min-w-0 flex-1 items-center gap-2 rounded-md pl-3 pr-1.5 text-left focus-visible:soft-ring-active" aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
        <IconTarget className={STATUS_ICON} aria-hidden="true" />
        <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
          {/* aria-live 只包状态标题，避免展开/收起切换截断文本时读屏软件重复播报整段目标。 */}
          <span className={STATUS_TITLE} aria-live="polite" aria-atomic="true">{t('chat.goal.status.'+goalDisplayStatus(goal))}</span>
          {!expanded && <span className={cn(STATUS_DETAIL, 'flex-1')}>{goal.objective}</span>}
        </span>
        {rounds !== null && <span className={STATUS_META} aria-live="off">{t('chat.goal.rounds', { count: n(rounds) })}</span>}
        <IconChevronDown className={cn(STATUS_CHEVRON, expanded && 'rotate-180')} aria-hidden="true" />
      </button>
      <div className="flex shrink-0 items-center gap-1" role="group" aria-label={t('chat.goal.actions')}>
        {(['edit', ...(toggle ? [toggle] : []), 'clear'] as GoalAction[]).map(kind => {
          const name = kind === 'clear' ? 'delete' : kind, Glyph = kind === 'edit' ? IconPencil : kind === 'pause' ? IconPlayerPause : kind === 'resume' ? IconPlayerPlay : IconTrash
          return <Tooltip key={kind}><TooltipTrigger asChild><IconButton variant="ghost" size="xs" className={kind === 'clear' ? 'text-muted-foreground hover:bg-destructive/10 hover:text-destructive' : 'text-muted-foreground hover:text-foreground'} disabled={busy} label={t('chat.goal.'+name)} onClick={() => {
            if (kind === 'edit' || kind === 'clear') setDialog({ action: kind, goal: structuredClone(goal) })
            else action(goal, kind)
          }} icon={sending?.goalAction === kind ? <IconLoader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : <Glyph className="size-3.5" />} /></TooltipTrigger><TooltipContent side="top">{t('chat.goal.'+name)}</TooltipContent></Tooltip>
        })}
      </div>
    </div>
    {/* 展开正文自带 max-h-24 内部滚动，避免挤压同一状态卡里的队列或展开待办。 */}
    {expanded && <div className="max-h-24 overflow-y-auto overscroll-contain px-3 pb-2 text-xs">
      <p className="text-selectable whitespace-pre-wrap wrap-anywhere leading-relaxed text-foreground">{goal.objective}</p>
      {goal.phase === 'blocked' && goal.blockedReason && <p className="text-selectable mt-1.5 whitespace-pre-wrap wrap-anywhere text-muted-foreground">{t('chat.goal.blockedReason', { reason: goal.blockedReason })}</p>}
    </div>}
    <span className="sr-only" aria-live="polite">{sending?.goalAction && t('chat.goal.pending.'+(sending.goalAction === 'clear' ? 'delete' : sending.goalAction))}</span>
    <Dialog open={!!dialog} onOpenChange={open => { if (!open) setDialog(null) }}>
      {dialog?.action === 'edit' && <GoalEditDialog initial={dialog.goal.objective} onCancel={() => setDialog(null)} onConfirm={value => { action(dialog.goal, 'edit', value); setDialog(null) }} />}
      {dialog?.action === 'clear' && <DialogContent className="max-w-md">
        {/* 说明与目标原文同在描述区，原文放进可滚动的灰底块。 */}
        <DialogHeader><DialogTitle>{t('chat.goal.deleteTitle')}</DialogTitle><DialogDescription asChild><div className="space-y-3"><span className="block">{t('chat.goal.deleteDescription')}</span><span className="text-selectable block max-h-32 overflow-y-auto break-all rounded-md bg-muted px-3 py-2 text-xs leading-relaxed text-foreground">{dialog.goal.objective}</span></div></DialogDescription></DialogHeader>
        <DialogFooter><Button size="xl" variant="ghost" onClick={() => setDialog(null)}>{t('common.cancel')}</Button><Button size="xl" variant="destructive" onClick={() => { action(dialog.goal, 'clear'); setDialog(null) }}>{t('common.delete')}</Button></DialogFooter>
      </DialogContent>}
    </Dialog>
  </section>
}

/** 编辑目标：单行输入，打开时聚焦并全选，回车提交，空值提示必填而不是禁用保存。 */
function GoalEditDialog({ initial, onConfirm, onCancel }: { initial: string; onConfirm(value: string): void; onCancel(): void }) {
  const { t } = useCoreMessages(), input = useRef<HTMLInputElement>(null), [value, setValue] = useState(initial), [required, setRequired] = useState(false)
  function confirm() {
    if (!value.trim()) { setRequired(true); input.current?.focus(); return }
    onConfirm(value.trim())
  }
  return <DialogContent className="max-w-md" onOpenAutoFocus={event => { event.preventDefault(); input.current?.focus(); input.current?.select() }}>
    <DialogHeader><DialogTitle>{t('chat.goal.editTitle')}</DialogTitle><DialogDescription>{t('chat.goal.editDescription')}</DialogDescription></DialogHeader>
    <form onSubmit={event => { event.preventDefault(); confirm() }}>
      <Input ref={input} aria-label={t('chat.goal.editTitle')} aria-invalid={required || undefined} value={value} className={required ? 'border-destructive' : undefined} onChange={event => { setValue(event.target.value); if (event.target.value.trim()) setRequired(false) }} />
      {required && <p role="alert" className="mt-1.5 text-xs text-destructive">{t('common.required')}</p>}
    </form>
    <DialogFooter><Button size="xl" variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button><Button size="xl" variant="primary" type="button" onClick={confirm}>{t('common.save')}</Button></DialogFooter>
  </DialogContent>
}
