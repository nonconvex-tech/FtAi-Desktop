import { useState } from 'react'
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, openExternal, useShellNotice } from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import { IconBrandOpenai, IconExternalLink, IconPlus } from '@tabler/icons-react'
import type { Account } from './host-types.ts'
import type { Runtime } from './runtime.ts'

type Translate = MessageScope['t']

/** 邮箱可能相同或缺失。显示宿主分配的稳定短码，操作只传原记录 ID。 */
export function accountName(t: Translate, account: Account) {
  return account.email
    ? t('accounts.identifier', { email: account.email, label: account.label })
    : t('accounts.code', { label: account.label })
}

export function UsageButton({ t, style = 'outline' }: { t: Translate; style?: 'link' | 'outline' | 'default' }) {
  const { showNotice } = useShellNotice()
  return <Button variant={style} size={style === 'link' ? 'xs' : 'sm'} onClick={() => {
    void openExternal('https://chatgpt.com/settings/usage').catch(() => showNotice('error', t('usage.openFailed')))
  }}>
    {t('usage.manage')}<IconExternalLink aria-hidden />
  </Button>
}

export function Welcome({ t, onClose }: { t: Translate; onClose(): void }) {
  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent>
      <div className="text-center sm:text-left"><IconBrandOpenai aria-hidden className="inline-block size-8" /></div>
      <DialogHeader>
        <DialogTitle>{t('usage.enabled')}</DialogTitle>
        <DialogDescription>{t('usage.welcome')}</DialogDescription>
      </DialogHeader>
      <DialogFooter className="gap-y-2">
        <UsageButton t={t} />
        <Button autoFocus size="sm" onClick={onClose}>{t('usage.dismiss')}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

interface ActionProps {
  t: Translate
  runtime: Runtime
  disabled: boolean
}

/** 新增、重新登录、重新授权均先披露用途；只有确认按钮可以让宿主启动浏览器。 */
export function SignIn({ t, runtime, disabled, account, add, onStart }: ActionProps & {
  account?: Account
  add?: boolean
  onStart?(): void
}) {
  const [open, setOpen] = useState(false)
  const returning = account?.state === 'signedOut' || account?.state === 'expired'
  const label = account ? t(returning ? 'accounts.signIn' : 'accounts.authorize') : t(add ? 'accounts.add' : 'signIn')
  return <>
    <Button variant="outline" disabled={disabled} onClick={() => setOpen(true)}>
      {add ? <IconPlus aria-hidden /> : !account && <IconBrandOpenai aria-hidden />}
      {label}
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('consent.title')}</DialogTitle>
          {account && <p className="text-sm font-medium">{accountName(t, account)}</p>}
          <DialogDescription>{t('consent.purpose')}</DialogDescription>
        </DialogHeader>
        <p className="text-sm">{t('consent.requests')}</p>
        <p className="text-sm text-muted-foreground">{t('consent.storage')}</p>
        <DialogFooter className="gap-y-2">
          <Button variant="ghost" onClick={() => setOpen(false)}>{t('cancel')}</Button>
          <Button data-oai-siwc-button="" variant="outline" disabled={disabled} onClick={() => {
            setOpen(false)
            void runtime.signIn(account?.id ?? null)
            onStart?.()
          }}><IconBrandOpenai aria-hidden />{t('signIn')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}

export function SignOut({ t, runtime, account, disabled }: ActionProps & { account: Account }) {
  const [open, setOpen] = useState(false)
  return <>
    <Button variant="outline" disabled={disabled} onClick={() => setOpen(true)}>{t('accounts.signOut')}</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('accounts.confirm')}</DialogTitle>
          <p className="text-sm font-medium">{accountName(t, account)}</p>
          <DialogDescription>{t('accounts.revoke')}</DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-y-2">
          <Button variant="outline" onClick={() => setOpen(false)}>{t('cancel')}</Button>
          <Button variant="destructive" disabled={disabled} onClick={() => {
            setOpen(false)
            void runtime.signOut(account.id)
          }}>{t('accounts.signOut')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
}
