import { useSyncExternalStore } from 'react'
import { Badge, Button, Notice, SettingsGroup, SettingsPage, SettingsRow, Spinner, useMessages } from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { SubscriptionErrorRecoveryProps } from '@ftai/plugin-sdk-internal/app'
import { IconBrandOpenai, IconChevronRight, IconRefresh } from '@tabler/icons-react'
import { accountName, SignIn, SignOut, UsageButton, Welcome } from './actions.tsx'
import type { Account, Status } from './host-types.ts'
import { currentAccount, type Runtime } from './runtime.ts'
import { recovery } from './recovery.ts'

type Translate = MessageScope['t']

function AccountRow({ account, status, t, runtime, disabled }: {
  account: Account; status: Status; t: Translate; runtime: Runtime; disabled: boolean
}) {
  const { state } = account
  const active = account.id === status.currentId
  const signedOut = state === 'signedOut' || state === 'expired'
  const paused = state === 'limited' || state === 'restricted'
  const switchable = !active && (state === 'authorized' || paused)
  return <SettingsRow
    title={account.email || t('feature.title')}
    truncateTitle
    titleSuffix={active && <Badge>{t('accounts.current')}</Badge>}
    description={t('accounts.status', { label: account.label, state: t(`state.${state}`) })}
    action={<>
      {switchable && <Button variant="outline" disabled={disabled} onClick={() => void runtime.switchAccount(account.id)}>
        {t('accounts.switch')}
      </Button>}
      {!switchable && (!paused || (state === 'restricted' && status.issue === 'permission')) &&
        <SignIn {...{ t, runtime, account, disabled }} />}
      {!signedOut && <SignOut {...{ t, runtime, account, disabled }} />}
    </>}
  />
}

function Models({ status, t, disabled, runtime }: {
  status: Status; t: Translate; disabled: boolean; runtime: Runtime
}) {
  return <SettingsGroup title={t('models.title')} action={
    <Button variant="outline" size="sm" disabled={disabled} onClick={() => void runtime.refresh()}>
      {status.loading ? <Spinner size="sm" /> : <IconRefresh aria-hidden />}{t('models.refresh')}
    </Button>
  }>
    {!status.models.length && <SettingsRow title={t(status.loading ? 'models.loading' : 'models.empty')} />}
    {status.models.map(model => <SettingsRow key={model.id} title={model.name} truncateTitle action={<>
      {model.images && <span className="text-xs text-muted-foreground">{t('models.images')}</span>}
      {!!model.reasoningEfforts.length && <span className="text-xs text-muted-foreground">{t('models.reasoning')}</span>}
    </>} />)}
  </SettingsGroup>
}

function summary(t: Translate, status: Status) {
  if (status.signingIn) return t('waiting')
  if (status.issue) return t(`issue.${status.issue}`)
  const current = currentAccount(status)
  if (current) return accountName(t, current)
  return t(status.accounts.length ? 'accounts.choose' : 'feature.description')
}

export function createViews(runtime: Runtime, scope: MessageScope) {
  function useSnapshot() {
    return useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
  }

  function SummaryRow({ onOpen }: { onOpen(): void }) {
    const { t } = useMessages(scope)
    const { status, pending, failure } = useSnapshot()
    const current = currentAccount(status)
    if (!status || (status.loading && !status.accounts.length)) return <SettingsRow title={t('feature.title')} description={t(failure ? 'issue.connection' : 'loading')} action={
      failure ? <Button variant="outline" onClick={runtime.connect}>{t('retry')}</Button> : <Spinner />
    } />
    const first = !status.accounts.length && !status.signingIn
    return <SettingsRow
      title={t('feature.title')}
      titleSuffix={current && <Badge tone={current.state === 'authorized' ? 'neutral' : 'warning'}>{t(`state.${current.state}`)}</Badge>}
      description={failure ? t(`issue.${failure}`) : summary(t, status)}
      action={first
        ? <SignIn t={t} runtime={runtime} disabled={!!pending || status.loading} onStart={onOpen} />
        : <Button variant="outline" onClick={onOpen}>{t('manage')}<IconChevronRight aria-hidden /></Button>}
    />
  }

  function DetailView({ onBack }: { onBack(): void }) {
    const { t } = useMessages(scope)
    const { status, pending, failure } = useSnapshot()
    const current = currentAccount(status)
    const disabled = !status || status.signingIn || status.loading || !!pending
    const issue = failure ?? status?.issue
    const usageIssue = issue === 'limited' || issue === 'revocation'
    // 暂停使用的账号只能由用户手动恢复；不自动换号，也不引导用反复登录绕过限制。
    const refreshable = current && (current.state === 'authorized' || current.state === 'limited' || current.state === 'restricted')
    return <SettingsPage
      title={t('title')} back onBack={onBack}
      description={t('feature.description')}
      action={!!status?.accounts.length && <SignIn {...{ t, runtime, disabled }} add />}
    >
      {!status && !failure && <Spinner label={t('loading')} />}
      {status && !status.signingIn && (pending || status.loading) && <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner size="sm" />{t(pending === 'signIn' ? 'opening' : 'working')}
      </div>}
      {status?.signingIn && <Notice title={t('waiting')} action={
        <Button variant="outline" size="sm" disabled={pending === 'cancel'} onClick={() => void runtime.cancel()}>
          {t('cancelLogin')}
        </Button>
      } />}
      {issue && <Notice tone="warning" title={t(`issue.${issue}`)} action={
        usageIssue ? <UsageButton t={t} style="default" /> : failure === 'connection' &&
          <Button variant="outline" size="sm" onClick={runtime.connect}>{t('retry')}</Button>
      } />}
      {status && !!status.accounts.length && <SettingsGroup title={t('accounts.title')}>
        {status.accounts.map(account => <AccountRow key={account.id} {...{ account, t, runtime, disabled, status }} />)}
      </SettingsGroup>}
      {status && !status.accounts.length && !status.signingIn && <SettingsGroup>
        <SettingsRow title={t('feature.title')} action={<SignIn {...{ t, runtime, disabled }} />} />
      </SettingsGroup>}
      {status && refreshable && <Models {...{ status, t, runtime, disabled }} />}
      {refreshable && !usageIssue && <SettingsGroup>
        <SettingsRow title={t('usage.title')} description={t('usage.details')} action={<UsageButton t={t} />} />
      </SettingsGroup>}
    </SettingsPage>
  }

  function Overlay() {
    const { t } = useMessages(scope)
    const { welcome } = useSnapshot()
    return welcome ? <Welcome t={t} onClose={runtime.dismissWelcome} /> : null
  }

  function Usage() {
    const { t } = useMessages(scope)
    return <div className="flex flex-wrap items-center justify-between gap-1">
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
        <IconBrandOpenai aria-hidden className="size-4" />{t('usage.using')}
      </span>
      <UsageButton t={t} style="link" />
    </div>
  }

  function ErrorRecovery(props: SubscriptionErrorRecoveryProps) {
    const { t } = useMessages(scope)
    const problem = recovery(props)
    if (!problem) return <>{props.children}</>
    return <>
      <p className="mt-1 text-sm text-muted-foreground">{t(`issue.${problem}`)}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {problem === 'limited' && <UsageButton t={t} style="default" />}
        <Button variant="outline" size="sm" onClick={props.onOpen}>
          <IconBrandOpenai aria-hidden />{t('settings')}
        </Button>
      </div>
    </>
  }

  return { SummaryRow, DetailView, Overlay, Usage, ErrorRecovery }
}
