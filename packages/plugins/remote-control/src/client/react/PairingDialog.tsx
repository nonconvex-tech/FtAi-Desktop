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
import { useAccount } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { IconLoader2 } from '@tabler/icons-react'
import type { RemotePairingRequest } from '../host-types.ts'
import type { RemoteControlRuntime } from './runtime.ts'

const CODE_LENGTH = 6

/**
 * 新手机的配对确认（全局浮层）。手机与电脑经端到端加密握手后各自算出同一个 6 位验证码；中转若冒充任一端，
 * 两边的验证码就不同。这里不显示验证码，要用户照手机上的输入，由宿主比对：输错一次这次连接就结束，
 * 确认框换成失败说明；连续输错触发冷却时换成更强的提醒（可能有人冒充手机）。只有点「拒绝」才拒绝；关掉弹窗（Esc、遮罩、
 * 右上角）是稍后处理：不放行也不拒绝，那台设备继续等，过期前可从设备中心找回，误触不会把自己的设备拒掉。允许成功后提示一声；
 * 过期、断线或失效也保留明确结果，用户关闭后才处理下一台设备。
 */
export function createPairingDialog(runtime: RemoteControlRuntime, scope: MessageScope) {
  /** `queued` 是这一份之后还在等确认的请求数：处理完这一份会接着弹下一份，先说一声，免得被当成重复弹出随手关掉。 */
  function PairingRequestDialog({ request, queued }: { request: RemotePairingRequest, queued: number }) {
    const { t, n } = useMessages(scope), notice = useShellNotice()
    const [entered, setEntered] = useState(''), [submitting, setSubmitting] = useState(false)
    const [remaining, setRemaining] = useState(() => Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000)))
    useEffect(() => {
      // 倒计时不是 live region，避免每秒打断屏幕阅读器；到期结果由运行时统一切换。
      const update = () => setRemaining(Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000)))
      update()
      const timer = setInterval(update, 1000)
      return () => clearInterval(timer)
    }, [request.expiresAt])
    // 只认数字：用户照手机上 3 位一组的显示输入时可能带空格。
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
    // 每份请求独立持有 Dialog，作用于这一份，不能读取可变的“下一请求”。验证中不能放下（运行时也会忽略）。
    const reject = () => { if (!submitting) void runtime.respondPairing(request, null) }
    return <Dialog open onOpenChange={open => { if (!open && !submitting) runtime.deferPairing(request) }}>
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
          <Button variant="ghost" disabled={submitting} onClick={reject}>{t('pairing.reject')}</Button>
          <Button disabled={digits.length !== CODE_LENGTH || submitting} onClick={() => void confirm()}>
            {submitting && <IconLoader2 className="animate-spin" aria-hidden="true" />}
            {t(submitting ? 'pairing.approving' : 'pairing.approve')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  }
  return function RemoteControlPairingDialog() {
    const { t } = useMessages(scope), account = useAccount()
    const identity = account.user ? JSON.stringify([account.user.id, account.user.activeCompanyId]) : null
    const state = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    const result = state.identity === identity ? state.pairingResult : null
    if (result) {
      const device = result.request.deviceName || t('pairing.unnamedDevice')
      return <Dialog open onOpenChange={open => { if (!open) runtime.dismissPairingResult() }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t(`pairing.${result.kind}Title`)}</DialogTitle>
            <DialogDescription>
              {t(`pairing.${result.kind}Description`, { device })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={() => runtime.dismissPairingResult()}>{t('pairing.close')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    }
    const request = state.identity === identity ? state.currentPairing : null
    if (!request) return null
    // 换了一个请求就换一份弹窗，上一台设备输到一半的数字不会带过去。
    const queued = state.host?.pairingRequests.filter(other => other.requestId !== request.requestId).length ?? 0
    return <PairingRequestDialog key={request.requestId} request={request} queued={queued} />
  }
}
