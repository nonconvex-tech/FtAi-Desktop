import type { SubscriptionProvider } from '@ftai/plugin-sdk-internal/app'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'

// 只登记界面和状态读取方法。身份、凭据和真正的模型路由都由宿主插件维护。
const registry = createStore<readonly SubscriptionProvider[]>(() => [])

export const getSubscriptionProviders = registry.getState
export const subscribeSubscriptionProviders = registry.subscribe
export const useSubscriptionProviders = () => useStore(registry)
/** 某家服务商的订阅扩展；它自己的状态变了不重绘，要跟着变的用 {@link useSubscriptionProviders}。 */
export const useSubscriptionProvider = (provider: string | undefined) => useStore(registry, (items) => items.find((item) => item.provider === provider))

export function registerSubscriptionProvider(extension: SubscriptionProvider): () => void {
  if (!extension.provider.trim() || registry.getState().some(item => item.provider === extension.provider)) {
    throw new Error('Invalid or duplicate subscription provider')
  }
  let active = true
  const unsubscribe = extension.subscribe(() => {
    // 不缓存插件自己的状态；通知时只更新列表引用。撤销后迟到的旧代通知不能激活新代。
    if (active) registry.setState(items => [...items], true)
  })
  registry.setState(items => [...items, extension], true)
  return () => {
    if (!active) return
    active = false
    registry.setState(items => items.filter(item => item !== extension), true)
    unsubscribe()
  }
}

export function subscriptionAvailable(extension: SubscriptionProvider): boolean {
  return extension.isReady() && extension.isAvailable()
}

/** 与可编辑的 API Key 路由分开；卸载中的详情也不应落入普通编辑器。 */
export const subscriptionDetail = (provider: string) => `subscription:${provider}`
export const isSubscriptionDetail = (detail: string | null) => !!detail?.startsWith('subscription:')
