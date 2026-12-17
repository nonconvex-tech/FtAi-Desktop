import { registerSubscriptionProvider } from '@/lib/subscription-providers'

/** 只驱动内部 SDK 的就绪 / 可用状态，不依赖任何具体订阅插件。 */
export function subscriptionFixture(initial: boolean | null = true, provider = 'personal') {
  let available = initial
  const listeners = new Set<() => void>()
  const unregister = registerSubscriptionProvider({
    provider,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    isReady: () => available !== null,
    isAvailable: () => available === true,
    detailTitle: () => provider,
    pickerLabel: () => provider,
    SummaryRow: () => null,
    DetailView: () => null,
    Usage: () => null,
    ErrorRecovery: () => null,
  })
  return {
    unregister,
    publish(next: boolean) {
      available = next
      for (const listener of listeners) listener()
    },
  }
}
