import { useState } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Switch,
  useMessages,
} from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { RemoteControlState } from '../host-types.ts'
import type { RemoteControlRuntime } from './runtime.ts'

/** 破坏性操作的二次确认：确认时先关闭再执行。 */
export function ConfirmDialog({ open, onOpenChange, title, description, cancelLabel, confirmLabel, onConfirm }: {
  open: boolean
  onOpenChange(open: boolean): void
  title: string
  description: string
  cancelLabel: string
  confirmLabel: string
  onConfirm(): void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{cancelLabel}</Button>
          <Button
            variant="destructive"
            onClick={() => {
              onOpenChange(false)
              onConfirm()
            }}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * 「配对确认」开关（设备页与设置页共用）：打开直接生效；关掉会降低安全（同账号的设备不经确认就能控制这台电脑），先确认。
 */
export function PairingSwitch({ runtime, scope, host, busy }: {
  runtime: RemoteControlRuntime
  scope: MessageScope
  host: RemoteControlState | null
  busy: boolean
}) {
  const { t } = useMessages(scope)
  const [confirming, setConfirming] = useState(false)
  return (
    <>
      <Switch
        aria-label={t('settings.pairing')}
        checked={(host?.pairing ?? 'required') === 'required'}
        disabled={!host || busy}
        onCheckedChange={(required) => {
          if (required) void runtime.setPairing('required')
          else setConfirming(true)
        }}
      />
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('pairingOff.title')}
        description={t('pairingOff.description')}
        cancelLabel={t('cancel')}
        confirmLabel={t('pairingOff.confirm')}
        onConfirm={() => void runtime.setPairing('none')}
      />
    </>
  )
}
