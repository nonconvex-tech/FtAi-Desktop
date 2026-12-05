import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  useMessages,
  useShellNotice,
} from '@ftai/plugin-sdk/app'
import { useAccount, useFeatureViewActive } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { IconLoader2 } from '@tabler/icons-react'
import type { RemotePairingRequest } from '../host-types.ts'
import type { RemoteControlRuntime } from './runtime.ts'

const CODE_LENGTH = 6

/**
 * 新设备的配对确认（全局安全浮层）：
 * - 用户在首页聊天、设置等其他页面时必须即时拦截，防止陌生设备静默等待或被漏看；
 * - 用户正在「设备」专属页时，让位给页内「本机」卡片顶部的内联配对卡片，做到在设备页内零弹窗处理；
 * - 只有点「拒绝」才拒绝；关掉弹窗（Esc、遮罩、右上角）是稍后处理，过期前可在设备页找回。
 */
export function createPairingDialog(runtime: RemoteControlRuntime, scope: MessageScope) {
  function PairingRequestDialog({ request, queued }: { request: RemotePairingRequest, queued: number }) {
    const { t, n } = useMessages(scope), notice = useShellNotice()
    const [entered, setEntered] = useState(''), [submitting, setSubmitting] = useState(false)
    const [remaining, setRemaining] = useState(() => Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000)))
    useEffect(() => {
      const update = () => setRemaining(Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000)))
      update()
      const timer = setInterval(update, 1000)
      return () => clearInterval(timer)
    }, [request.expiresAt])
    const digits = entered.replace(/\D/g, '').slice(0, CODE_LENGTH)
    const device = request.deviceName || t('pairing.unnamedDevice')
    async function confirm() {
      if (digits.length !== CODE_LENGTH || submitting) return
      setSubmitting(true)
      try {
        if ((await runtime.respondPairing(request, digits)) === 'approved') notice.showNotice('success', t('pairing.approved', { device }))
      } finally {
        setSubmitting(false)
      }
    }
    const reject = () => { if (!submitting) void runtime.respondPairing(request, null) }
    return (
      <Dialog open onOpenChange={open => { if (!open && !submitting) runtime.deferPairing(request) }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('pairing.title')}</DialogTitle>
            <DialogDescription>{t('pairing.description', { device })}</DialogDescription>
            {queued > 0 && <p className="text-xs text-muted-foreground" data-pairing-queued>{t('pairing.queued', { count: n(queued) }, queued)}</p>}
          </DialogHeader>
          <form className="space-y-2" aria-busy={submitting} onSubmit={event => { event.preventDefault(); void confirm() }}>
            <Input
              value={entered}
              onChange={event => setEntered(event.target.value)}
              className="h-12 text-center font-mono text-2xl font-semibold tabular-nums tracking-widest"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              maxLength={CODE_LENGTH + 1}
              placeholder={t('pairing.codePlaceholder')}
              aria-label={t('pairing.codeLabel')}
              disabled={submitting}
            />
            <p className={`text-xs tabular-nums ${remaining <= 10 ? 'font-medium text-warning' : 'text-muted-foreground'}`}>
              {t('pairing.secondsRemaining', { count: n(remaining) }, remaining)}
            </p>
            <p className="text-xs text-muted-foreground">{t('pairing.warning')}</p>
            <p className="rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">{t('pairing.trustHint')}</p>
          </form>
          <DialogFooter>
            <Button size="xl" variant="ghost" disabled={submitting} onClick={reject}>{t('pairing.reject')}</Button>
            <Button size="xl" variant="primary" disabled={digits.length !== CODE_LENGTH || submitting} onClick={() => void confirm()}>
              {submitting && <IconLoader2 className="animate-spin" aria-hidden="true" />}
              {t(submitting ? 'pairing.approving' : 'pairing.approve')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }

  return function RemoteControlPairingDialog() {
    const { t } = useMessages(scope)
    const account = useAccount()
    const inDevicesPage = useFeatureViewActive('remote-control')
    const identity = account.user ? JSON.stringify([account.user.id, account.user.activeCompanyId]) : null
    const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)

    // 结果提示无论在哪一页都要给明确收尾，不让用户不知道输错或超时了
    const result = state.identity === identity ? state.pairingResult : null
    if (result) {
      const device = result.request.deviceName || t('pairing.unnamedDevice')
      return (
        <Dialog open onOpenChange={open => { if (!open) runtime.dismissPairingResult() }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{t(`pairing.${result.kind}Title`)}</DialogTitle>
              <DialogDescription>
                {t(`pairing.${result.kind}Description`, { device })}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button size="xl" variant="primary" onClick={() => runtime.dismissPairingResult()}>{t('pairing.close')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )
    }

    // 正在「设备」专属页时由页内内联卡片承载输入，避免遮罩打断
    if (inDevicesPage) return null

    const request = state.identity === identity ? state.currentPairing : null
    if (!request) return null
    const queued = state.host?.pairingRequests.filter(other => other.requestId !== request.requestId).length ?? 0
    return <PairingRequestDialog key={request.requestId} request={request} queued={queued} />
  }
}
