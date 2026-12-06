import { useState, useSyncExternalStore } from 'react'
import { Button, Input, SettingsPage, SettingsGroup, SettingsRow, useMessages } from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import type { Counter } from './counter.ts'
import type { GreetingState } from './remote.ts'
import type { GreetingCardData } from './card.ts'

/** 组件在 apply 中只创建一次；订阅函数与不可变快照在这一代内稳定。 */
export function createViews(messages: MessageScope, counter: Counter, greeting: GreetingState) {
  function Page() {
    const { t, n } = useMessages(messages)
    const { count, failed } = useSyncExternalStore(counter.subscribe, counter.getSnapshot, counter.getSnapshot)
    const remote = useSyncExternalStore(greeting.subscribe, greeting.getSnapshot, greeting.getSnapshot)
    const [name, setName] = useState('')
    return <SettingsPage title={t('page.title')} description={t('page.description')}>
      <SettingsGroup>
        <SettingsRow title={t('counter.title')} description={t('counter.description')}
          action={<Button variant="outline" size="sm" onClick={counter.increment}>{t('counter.increment')}</Button>}>
          <p className="hello-plugin-value" aria-live="polite">{t('counter.value', { count: n(count) }, count)}</p>
          {failed && <p className="hello-plugin-note" role="alert">{t('counter.failed')}</p>}
        </SettingsRow>
        <SettingsRow title={t('greet.title')} description={t('greet.description')}
          action={<Button variant="outline" size="sm" disabled={!remote.ready || remote.pending}
            onClick={() => { void greeting.greet(name.trim() || t('greet.defaultName')) }}>{t('greet.send')}</Button>}
          content={<Input value={name} onChange={event => { setName(event.target.value) }} aria-label={t('greet.name')} />}>
          {remote.result && <p className="hello-plugin-value" aria-live="polite">{t('greet.value', { name: remote.result.name })} {t('greet.count', { count: n(remote.result.count) }, remote.result.count)}</p>}
          {remote.failed && <p className="hello-plugin-note" role="alert">{t('greet.failed')}</p>}
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  }
  function Card({ data }: { data: GreetingCardData }) {
    const { t, n } = useMessages(messages)
    const remote = useSyncExternalStore(greeting.subscribe, greeting.getSnapshot, greeting.getSnapshot)
    return <section className="hello-plugin-card">
      <p>{t('card.title')}</p><p>{t('greet.value', { name: data.name })}</p>
      {remote.result && <p>{t('greet.count', { count: n(remote.result.count) }, remote.result.count)}</p>}
      {remote.failed && <p className="hello-plugin-note" role="alert">{t('greet.failed')}</p>}
      <Button variant="outline" size="sm" disabled={!remote.ready || remote.pending}
        onClick={() => { void greeting.greet(data.name) }}>{t('greet.again')}</Button>
    </section>
  }
  return { Page, Card }
}
