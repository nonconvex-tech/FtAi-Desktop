import { memo } from 'react'
import { useStore } from 'zustand'
import { IconArrowUp, IconPlayerStopFilled } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useDeviceName, useSessionDevice } from '@/composables/react/useRemoteDevice'
import { useNoModels, useSubmitStatus } from '@/composables/react/useSubmitStatus'
import type { SubmitStatus } from '@/stores/react/submit-status'
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/Tooltip'
import { InverseButton } from './InverseButton'

/** 工作树挡着发送时，按钮说明先做什么。 */
const BLOCKED_LABELS: Partial<Record<SubmitStatus, string>> = {
  worktreeRecovery: 'worktree.handoff.recoveryRequiredToContinue',
  worktreeRestore: 'worktree.restoreRequiredToContinue',
  worktreeFailed: 'worktree.retryRequiredToContinue',
  worktreeSetup: 'worktree.setupPendingSend',
}

/** 输入框的主按钮：同一时刻只有一个，是发送、停止这一轮，还是取消发送前的准备，由发送状态决定。 */
export const SendControls = memo(function SendControls({ sessionId }: { sessionId: string }) {
  const { sending, composer, workspace } = useApplication(), { t } = useCoreMessages()
  const status = useSubmitStatus(sessionId), noModels = useNoModels(sessionId),
    goal = useStore(workspace.drafts.store, (state) => !!state.drafts.get(sessionId)?.draftGoal),
    device = useSessionDevice(sessionId), deviceName = useDeviceName(device)
  if (status === 'preparing' || status === 'running' || status === 'stopping') {
    const label = t(status === 'preparing' ? 'chat.composer.cancelPreparingSend' : 'chat.composer.stop')
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <InverseButton size="icon-sm" disabled={status === 'stopping'} aria-label={label} onClick={() => sending.stop(sessionId)}><IconPlayerStopFilled /></InverseButton>
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </Tooltip>
    )
  }
  const disabled = !sending.canSubmit(sessionId),
    label = status === 'offline' && device
      ? t('sidebar.remoteDevices.notConnected', { device: deviceName })
      : t(BLOCKED_LABELS[status] ?? (goal ? 'chat.composer.sendAsGoal' : 'chat.composer.send')),
    tooltip = status === 'subscriptionGoal' ? t('chat.composer.subscriptionGoalUnsupported')
      : status === 'noModel' && noModels ? t('chat.composer.configureModelToSend') : label
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* 灰掉的按钮不触发提示，由外层接住指针和焦点 */}
        <span tabIndex={disabled ? 0 : undefined} className="inline-flex">
          <InverseButton size="icon-sm" disabled={disabled} aria-label={label} onClick={() => { void composer.requestSubmit(sessionId) }}><IconArrowUp stroke={2.5} /></InverseButton>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">{tooltip}</TooltipContent>
    </Tooltip>
  )
})
