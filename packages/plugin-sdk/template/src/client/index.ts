import type { Context } from 'cordis'
import type {} from '@ftai/plugin-sdk/features'
import type {} from '@ftai/plugin-sdk/remote'
import type {} from '@ftai-example/hello-plugin/remote'
import { preferences } from '@ftai/plugin-sdk/app'
import { IconSettings } from '@tabler/icons-react'
import { createCounter } from './counter.ts'
import { createGreeting } from './remote.ts'
import { parseGreetingCard } from './card.ts'
import { createViews } from './Views.tsx'
import zhCN from './i18n/zh-CN.ts'
import enUS from './i18n/en-US.ts'
import zhMeta from '../../locale/zh-CN.json'
import enMeta from '../../locale/en.json'
import './style.css'

export const name = '@ftai-example/hello-plugin'
export const inject = ['ftaiFeatures', 'remote']

/** 注册、私有文案与状态均由调用方作用域持有；组件不持有 Context，也不自行挂 React root。 */
export function apply(ctx: Context) {
  const messages = ctx.ftaiFeatures.createMessageScope({ 'zh-CN': zhCN, 'en-US': enUS })
  const counter = createCounter(preferences('hello-plugin'), () => ctx.ftaiFeatures.invalidate())
  const greeting = createGreeting()
  ctx.effect(() => () => { counter.dispose(); greeting.dispose() }, 'hello-plugin: state')
  const { Page, Card } = createViews(messages, counter, greeting)
  const label = () => (messages.locale() === 'zh-CN' ? zhMeta : enMeta).meta
  ctx.ftaiFeatures.register({
    id: 'hello-plugin', name: () => label().title, description: () => label().description,
    settings: { label: () => messages.t('page.title'), icon: IconSettings, group: 'personal', order: 99, component: Page },
    commands: [{ id: 'increment', label: () => messages.t('counter.increment'), run: counter.increment,
      shortcut: { mac: 'mod+shift+k', other: 'mod+shift+k' }, appMenu: 'help' }],
    markdownBlocks: [{ lang: 'hello-plugin-card', component: Card, parse: parseGreetingCard,
      plainText: data => messages.t('greet.value', { name: data.name }) }],
    setup: counter.start,
  })
  // 命名空间由宿主一半自动提供；撤销时解绑本次登记，不覆盖后来接手的调用端口。
  ctx.inject(['remote.helloPlugin'], remoteCtx => {
    const remote = remoteCtx.remote.helloPlugin
    remoteCtx.effect(() => greeting.bind(async name => {
      const result = await remote.greet(name)
      if (!result.ok) throw new Error(result.error.code)
      return result.value
    }), 'hello-plugin: remote')
  })
}
