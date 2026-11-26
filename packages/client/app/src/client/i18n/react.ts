import { compile, createCoreContext, fallbackWithLocaleChain, resolveValue, translate } from '@intlify/core-base'
import type { CoreOptions } from '@intlify/core-base'
import { isValidElement, type ReactNode } from 'react'
import { createMessages as createCoreMessages, type MessageResources } from './core'
import type { LocalePreference } from './locale'
import enUS from './messages/en-US'
import zhCN from './messages/zh-CN'
export type { MessageResources, LocaleSnapshot, MessageScope } from './core'

/** 节点插值只在 React 视图入口加载；纯翻译和服务适配共用 core 引擎。 */
export function createMessages(initial: LocalePreference = 'system') {
  const messages = createCoreMessages(initial)
  const parts = createCoreContext<ReactNode, CoreOptions<ReactNode>, MessageResources, {}, {}, string>({
    locale: messages.locale(), fallbackLocale: false, messages: { 'zh-CN': zhCN, 'en-US': enUS },
    messageCompiler: compile, messageResolver: resolveValue, localeFallbacker: fallbackWithLocaleChain,
    missingWarn: false, fallbackWarn: false, warnHtmlMessage: false,
    // 由 Intlify 按消息语序插入 React 节点；不用 HTML、分隔符替换或手工拆译文。
    processor: { type: 'react', normalize: values => values, interpolate: value => isValidElement(value) ? value : String(value ?? '') },
  })
  return {
    ...messages,
    renderParts(key: string, named: Record<string, ReactNode>): ReactNode[] {
      parts.locale = messages.locale()
      // translate 的重载默认返回 string；实际结果由上面的 processor 统一返回节点数组。
      const result = translate<typeof parts, string, never, never, never, never, ReactNode>(parts, key, named)
      return (Array.isArray(result) ? result : [result]).map(part => isValidElement(part) ? part : String(part ?? ''))
    },
  }
}
export type ApplicationMessages = ReturnType<typeof createMessages>
