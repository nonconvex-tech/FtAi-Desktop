import { registerManagedModelExtension } from '@/lib/managed-provider-registry'

/** 注册一条扩展托管路由，返回撤销函数；只声明路由 id，不依赖任何具体扩展。 */
export function managedExtensionFixture(providerId = 'managed-ext') {
  return registerManagedModelExtension({
    providerId,
    subscribe: () => () => {},
    isApplicable: () => true,
    isReady: () => true,
    isAuthorized: () => true,
  })
}
