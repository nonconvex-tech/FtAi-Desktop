import { useEffect, useState } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Spinner,
  useMessages,
  useShellNotice,
} from '@ftai/plugin-sdk/app'
import { useFeatureViewActive } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { RemotePairingRequest } from '../host-types.ts'
import { useRemoteControl } from './binding.ts'
import type { RemoteControlRuntime } from './runtime.ts'

const CODE_LENGTH = 6
/** 剩余不足这么多秒时用警示色提醒。 */
const URGENT_SECONDS = 10

const secondsLeft = (expiresAt: number) => Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))

/**
 * 配对确认的输入与提交（全局弹层与设备页内联卡片共用）：6 位验证码、到期倒计时与提交状态只在这一处。
 * 验证码由宿主比对；提交中不接受重复提交。
 */
export function usePairingForm(runtime: RemoteControlRuntime, scope: MessageScope, request: RemotePairingRequest) {
  const { t } = useMessages(scope)
  const notice = useShellNotice()
  const [entered, setEntered] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [remaining, setRemaining] = useState(() => secondsLeft(request.expiresAt))
  useEffect(() => {
    const update = () => setRemaining(secondsLeft(request.expiresAt))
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
  return {
    device,
    remaining,
    submitting,
    complete: digits.length === CODE_LENGTH,
    confirm,
    reject: () => { if (!submitting) void runtime.respondPairing(request, null) },
    inputProps: {
      value: entered,
      onChange: (event: { target: { value: string } }) => setEntered(event.target.value),
      inputMode: 'numeric',
      autoComplete: 'one-time-code',
      maxLength: CODE_LENGTH + 1,
      placeholder: t('pairing.codePlaceholder'),
      'aria-label': t('pairing.codeLabel'),
      disabled: submitting,
    } as const,
  }
}
type PairingForm = ReturnType<typeof usePairingForm>

export function PairingCodeInput({ form, autoFocus }: { form: PairingForm; autoFocus?: boolean }) {
  return <Input {...form.inputProps} autoFocus={autoFocus} className="text-center font-mono text-lg font-semibold tabular-nums tracking-widest" />
}

/** 剩余秒数；临期用警示色。颜色以外的样式随外层文字。 */
export function SecondsRemaining({ form, scope }: { form: PairingForm; scope: MessageScope }) {
  const { t, n } = useMessages(scope)
  return (
    <span className={`tabular-nums ${form.remaining <= URGENT_SECONDS ? 'font-medium text-warning' : ''}`}>
      {t('pairing.secondsRemaining', { count: n(form.remaining) }, form.remaining)}
    </span>
  )
}

export function ApproveButton({ form, scope, type }: { form: PairingForm; scope: MessageScope; type: 'submit' | 'button' }) {
  const { t } = useMessages(scope)
  return (
    <Button type={type} disabled={!form.complete || form.submitting} onClick={type === 'button' ? () => void form.confirm() : undefined}>
      {form.submitting && <Spinner />}
      {t(form.submitting ? 'pairing.approving' : 'pairing.approve')}
    </Button>
  )
}

/**
 * 新设备的配对确认（全局安全浮层）：
 * - 用户在首页聊天、设置等其他页面时必须即时拦截，防止陌生设备静默等待或被漏看；
 * - 用户正在「设备」专属页时，让位给页内「本机」卡片顶部的内联配对卡片，做到在设备页内零弹窗处理；
 * - 只有点「拒绝」才拒绝；关掉弹窗（Esc、遮罩、右上角）是稍后处理，过期前可在设备页找回。
 */
export function createPairingDialog(runtime: RemoteControlRuntime, scope: MessageScope) {
  function PairingRequestDialog({ request, queued }: { request: RemotePairingRequest, queued: number }) {
    const { t, n } = useMessages(scope)
    const form = usePairingForm(runtime, scope, request)
    return (
      <Dialog open onOpenChange={open => { if (!open && !form.submitting) runtime.deferPairing(request) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('pairing.title')}</DialogTitle>
            <DialogDescription>{t('pairing.description', { device: form.device })}</DialogDescription>
            {queued > 0 && <p className="text-xs text-muted-foreground" data-pairing-queued>{t('pairing.queued', { count: n(queued) }, queued)}</p>}
          </DialogHeader>
          <form className="space-y-2" aria-busy={form.submitting} onSubmit={event => { event.preventDefault(); void form.confirm() }}>
            <PairingCodeInput form={form} autoFocus />
            <p className="text-xs text-muted-foreground"><SecondsRemaining form={form} scope={scope} /></p>
            <p className="text-xs text-muted-foreground">{t('pairing.warning')}</p>
            <p className="rounded-md bg-muted p-2 text-xs text-muted-foreground">{t('pairing.trustHint')}</p>
          </form>
          <DialogFooter>
            <Button variant="ghost" disabled={form.submitting} onClick={form.reject}>{t('pairing.reject')}</Button>
            <ApproveButton form={form} scope={scope} type="button" />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }

  return function RemoteControlPairingDialog() {
    const { t } = useMessages(scope)
    const inDevicesPage = useFeatureViewActive('remote-control')
    const { state, identity, host } = useRemoteControl(runtime)

    // 结果提示无论在哪一页都要给明确收尾，不让用户不知道输错或超时了
    const result = state.identity === identity ? state.pairingResult : null
    if (result) {
      const device = result.request.deviceName || t('pairing.unnamedDevice')
      return (
        <Dialog open onOpenChange={open => { if (!open) runtime.dismissPairingResult() }}>
          <DialogContent>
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
      )
    }

    // 正在「设备」专属页时由页内内联卡片承载输入，避免遮罩打断
    if (inDevicesPage) return null

    const request = state.identity === identity ? state.currentPairing : null
    if (!request) return null
    const queued = host?.pairingRequests.filter(other => other.requestId !== request.requestId).length ?? 0
    return <PairingRequestDialog key={request.requestId} request={request} queued={queued} />
  }
}
