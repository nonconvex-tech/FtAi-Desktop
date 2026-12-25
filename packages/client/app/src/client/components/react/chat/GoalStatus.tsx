import { useRef, useState } from 'react'
import { useStore } from 'zustand'
import { IconTarget, IconPencil, IconPlayerPause, IconPlayerPlay, IconTrash } from '@tabler/icons-react'
import type { ChatGoal } from '@/types'
import { composerVisibleGoal, goalDisplayStatus, goalToggleAction, goalVisibleRounds, type OpenGoal } from '@/lib/chat-goal'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSessionValue } from '@/composables/react/useSession'
import type { GoalAction } from '@/stores/react/sending'
import { Button } from '../ui/Button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '../ui/Dialog'
import { Input } from '../ui/Input'
import { Spinner } from '../ui/Spinner'
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/Tooltip'
import { STATUS_ICON, StatusItem } from './StatusItem'

// 动作键 clear 对应的文案键叫 delete。
const GOAL_ACTION = {
  edit: { Glyph: IconPencil, label: 'edit' },
  pause: { Glyph: IconPlayerPause, label: 'pause' },
  resume: { Glyph: IconPlayerPlay, label: 'resume' },
  clear: { Glyph: IconTrash, label: 'delete' },
} as const satisfies Record<GoalAction, { Glyph: typeof IconPencil; label: string }>

/** 还没完成的 Goal。侧聊没有 Goal 的入口（分叉时宿主插件清掉了继承来的 Goal），不显示。 */
export function GoalStatus({ sessionId }: { sessionId: string }) {
  const { goals } = useApplication()
  const sideChat = useSessionValue(sessionId, session => !!session.ephemeralKind),
    goal = useStore(goals.store, state => composerVisibleGoal(state.goals.get(sessionId)))
  return goal && !sideChat ? <OpenGoalStatus sessionId={sessionId} goal={goal} /> : null
}

function OpenGoalStatus({ sessionId, goal }: { sessionId: string; goal: OpenGoal }) {
  const { sending } = useApplication(), { t, n } = useCoreMessages()
  // 只在目标动作进行中禁用，发送准备阶段按钮仍可点。
  const running = useStore(sending.store, state => state.sessions.get(sessionId)?.goalAction)
  const [dialog, setDialog] = useState<{ action: 'edit' | 'clear'; goal: ChatGoal } | null>(null)
  const toggle = goalToggleAction(goal), rounds = goalVisibleRounds(goal.roundsStarted), close = () => setDialog(null)
  const act = (expected: ChatGoal, kind: GoalAction, value?: string) => { void sending.changeGoal(sessionId, expected, kind, value) }
  return <>
    <StatusItem
      label={t('chat.goal.label')}
      busy={!!running}
      // 标题行加最多 96px 的正文，自己滚动，不和同一张卡里展开的待办互相挤
      className="max-h-31 shrink-0"
      bodyClassName="px-3 pb-2 text-xs"
      icon={<IconTarget className={STATUS_ICON} aria-hidden="true" />}
      // 只播报状态，展开、收起时不重复念整段目标
      title={<span aria-live="polite" aria-atomic="true">{t('chat.goal.status.'+goalDisplayStatus(goal))}</span>}
      summary={goal.objective}
      meta={rounds !== null && t('chat.goal.rounds', { count: n(rounds) })}
      actions={
        <div className="-ms-0.5 me-3 flex shrink-0 items-center gap-1" role="group" aria-label={t('chat.goal.actions')}>
          {(['edit', ...(toggle ? [toggle] : []), 'clear'] as GoalAction[]).map(kind => {
            const { Glyph, label } = GOAL_ACTION[kind]
            return <Tooltip key={kind}><TooltipTrigger asChild><Button variant="ghost" size="icon-xs" disabled={!!running} aria-label={t('chat.goal.'+label)} onClick={() => {
              if (kind === 'edit' || kind === 'clear') setDialog({ action: kind, goal: structuredClone(goal) })
              else act(goal, kind)
            }}>{running === kind ? <Spinner /> : <Glyph />}</Button></TooltipTrigger><TooltipContent side="top">{t('chat.goal.'+label)}</TooltipContent></Tooltip>
          })}
          <span className="sr-only" aria-live="polite">{running && t('chat.goal.pending.'+GOAL_ACTION[running].label)}</span>
        </div>
      }
    >
      <p className="text-selectable whitespace-pre-wrap wrap-anywhere leading-relaxed text-foreground">{goal.objective}</p>
      {goal.phase === 'blocked' && goal.blockedReason && <p className="text-selectable mt-1.5 whitespace-pre-wrap wrap-anywhere text-muted-foreground">{t('chat.goal.blockedReason', { reason: goal.blockedReason })}</p>}
    </StatusItem>
    <Dialog open={!!dialog} onOpenChange={open => { if (!open) close() }}>
      {dialog?.action === 'edit' && <GoalEditDialog initial={dialog.goal.objective} onCancel={close} onConfirm={value => { act(dialog.goal, 'edit', value); close() }} />}
      {dialog?.action === 'clear' && <DialogContent>
        {/* 说明与目标原文同在描述区，原文放进可滚动的灰底块。 */}
        <DialogHeader><DialogTitle>{t('chat.goal.deleteTitle')}</DialogTitle><DialogDescription asChild><div className="space-y-3"><span className="block">{t('chat.goal.deleteDescription')}</span><span className="text-selectable block max-h-32 overflow-y-auto break-all rounded-md bg-muted px-3 py-2 text-xs leading-relaxed text-foreground">{dialog.goal.objective}</span></div></DialogDescription></DialogHeader>
        <DialogFooter><Button variant="ghost" onClick={close}>{t('common.cancel')}</Button><Button variant="destructive" onClick={() => { act(dialog.goal, 'clear'); close() }}>{t('common.delete')}</Button></DialogFooter>
      </DialogContent>}
    </Dialog>
  </>
}

/** 编辑目标：单行输入，打开时聚焦并全选，回车提交，空值提示必填而不是禁用保存。 */
function GoalEditDialog({ initial, onConfirm, onCancel }: { initial: string; onConfirm(value: string): void; onCancel(): void }) {
  const { t } = useCoreMessages(), input = useRef<HTMLInputElement>(null), [value, setValue] = useState(initial), [required, setRequired] = useState(false)
  function confirm() {
    if (!value.trim()) { setRequired(true); input.current?.focus(); return }
    onConfirm(value.trim())
  }
  return <DialogContent onOpenAutoFocus={event => { event.preventDefault(); input.current?.focus(); input.current?.select() }}>
    <DialogHeader><DialogTitle>{t('chat.goal.editTitle')}</DialogTitle><DialogDescription>{t('chat.goal.editDescription')}</DialogDescription></DialogHeader>
    <form onSubmit={event => { event.preventDefault(); confirm() }}>
      <Input ref={input} aria-label={t('chat.goal.editTitle')} aria-invalid={required || undefined} value={value} onChange={event => { setValue(event.target.value); if (event.target.value.trim()) setRequired(false) }} />
      {required && <p role="alert" className="mt-1.5 text-xs text-destructive">{t('common.required')}</p>}
    </form>
    <DialogFooter><Button variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button><Button type="button" onClick={confirm}>{t('common.save')}</Button></DialogFooter>
  </DialogContent>
}
