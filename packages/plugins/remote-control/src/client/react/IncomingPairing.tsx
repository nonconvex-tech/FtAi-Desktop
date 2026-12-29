import { Button, StatusDot, SurfaceCard, useMessages } from '@ftai/plugin-sdk/app'
import { RowFrame } from '@ftai/plugin-sdk-internal/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { RemotePairingRequest } from '../host-types.ts'
import { incomingPairings, useRemoteControl } from './binding.ts'
import { ApproveButton, PairingCodeInput, SecondsRemaining, usePairingForm } from './PairingDialog.tsx'
import type { RemoteControlRuntime } from './runtime.ts'

/**
 * 「设备」页顶部的来访配对区：别的设备请求控制本机时，在这里输入对方显示的 6 位验证码，允许或拒绝；放到稍后处理的也从这里找回。
 * 全局的确认弹层在本页让位（见 PairingDialog.tsx），所以每个标签与接入子页都要放它，漏放的那一页会让请求悄悄过期。
 */
export function IncomingPairing({ runtime, scope }: { runtime: RemoteControlRuntime; scope: MessageScope }) {
  const { t, n } = useMessages(scope)
  const { state, host } = useRemoteControl(runtime)
  const { request, queued, count } = incomingPairings(state, host)
  if (count === 0) return null
  return (
    <SurfaceCard data-incoming-pairing>
      {request ? (
        <PairingRequest key={request.requestId} request={request} queued={queued} runtime={runtime} scope={scope} />
      ) : (
        <RowFrame attention>
          <div className="flex items-center gap-2 text-sm font-medium text-foreground">
            <StatusDot tone="warning" />
            <span>{t('pairing.deferred', { count: n(count) }, count)}</span>
          </div>
          <Button onClick={() => runtime.resumePairing()}>{t('pairing.resumeAction')}</Button>
        </RowFrame>
      )}
    </SurfaceCard>
  )
}

function PairingRequest({ request, queued, runtime, scope }: {
  request: RemotePairingRequest
  queued: number
  runtime: RemoteControlRuntime
  scope: MessageScope
}) {
  const { t, n } = useMessages(scope)
  const form = usePairingForm(runtime, scope, request)
  return (
    <div className="bg-warning/10 px-4 py-3" data-inline-pairing={request.requestId}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          {/* 只播报这一句：倒计时每秒在变，不能放进播报区 */}
          <p role="alert" className="text-sm font-medium text-foreground">{t('pairing.inlineTitle', { device: form.device })}</p>
          <p className="text-xs text-muted-foreground">
            {t('pairing.inlineHint')}
            {' · '}
            <SecondsRemaining form={form} scope={scope} />
            {queued > 0 && ` · ${t('pairing.queued', { count: n(queued) }, queued)}`}
          </p>
        </div>
        <form
          className="flex flex-wrap items-center gap-2"
          aria-busy={form.submitting}
          onSubmit={(event) => {
            event.preventDefault()
            void form.confirm()
          }}
        >
          <div className="w-32">
            <PairingCodeInput form={form} />
          </div>
          <Button type="button" variant="ghost" disabled={form.submitting} onClick={form.reject}>
            {t('pairing.reject')}
          </Button>
          <ApproveButton form={form} scope={scope} type="submit" />
        </form>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{t('pairing.warning')}</p>
    </div>
  )
}
