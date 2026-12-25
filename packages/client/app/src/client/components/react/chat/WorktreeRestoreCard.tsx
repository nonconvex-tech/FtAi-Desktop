import { useStore } from 'zustand'
import { cn } from '@/lib/utils'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Spinner } from '../ui/Spinner'
import { InverseButton } from './InverseButton'

/**
 * 工作树已被自动清理、用户再次发送时出现的还原卡：
 * 检查中只给转圈的禁用按钮；可还原给还原按钮，占用判断沿用发送门禁；无法检查或还原失败换成 destructive 卡与「重试」。
 */
export function WorktreeRestoreCard({ sessionId }: { sessionId: string }) {
  const app = useApplication(), { t } = useCoreMessages()
  const snapshot = useStore(app.workspace.store, state => !!state.sessions.get(sessionId)?.worktree?.cleanupSnapshot)
  const sending = useStore(app.sending.store, state => state.sessions.get(sessionId))
  if (!snapshot || !sending?.restorePrompted) return null
  const { restoreStatus: status, restoring } = sending, unavailable = status === 'unavailable'
  return <div className={cn('surface-card mb-2 rounded-surface px-3 py-2', unavailable ? 'bg-destructive/8' : 'bg-card')} role="status" aria-live="polite">
    <div className="flex items-center gap-3">
      <div className="min-w-0 flex-1 text-xs">
        <span className="font-semibold text-foreground">{t(unavailable ? 'worktree.restoreUnavailableTitle' : 'worktree.restoreCardTitle')}</span>
        <span className="ml-2 text-muted-foreground">{t(unavailable ? 'worktree.restoreUnavailableDescription' : 'worktree.restoreCardDescription')}</span>
      </div>
      {status === 'restorable'
        ? <InverseButton size="xs" className="shrink-0" disabled={sending.preparing || restoring} onClick={() => { void app.sending.restore(sessionId) }}>
          {restoring && <Spinner />}
          {t(restoring ? 'worktree.restoring' : 'worktree.restoreWorktree')}
        </InverseButton>
        : status === 'checking'
          ? <InverseButton size="xs" className="shrink-0" disabled>
            <Spinner />
            {t('worktree.restoreCardChecking')}
          </InverseButton>
          : <InverseButton size="xs" className="shrink-0" onClick={() => { void app.sending.inspectRestore(sessionId) }}>{t('worktree.retryRestoreInspection')}</InverseButton>}
    </div>
  </div>
}
