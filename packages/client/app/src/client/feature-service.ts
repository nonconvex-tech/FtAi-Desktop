import { Service, type Context } from 'cordis'
import type { FeatureDefinition, FeatureMessages, FtaiFeatures, MessageScope } from '@ftai/plugin-sdk/features'
import { createMessages, type MessageResources } from '@/i18n/react'
import { createFeatureRegistry } from '@/stores/react/features'

/** 注册早于应用挂载；此代客户端持有定义和语言桥，应用重挂只重接运行资源。 */
export function createFeaturePlatform() {
  const registry = createFeatureRegistry()
  const messages = createMessages()
  return { registry, messages, dispose() { registry.dispose(); messages.dispose() } }
}
export type FeaturePlatform = ReturnType<typeof createFeaturePlatform>

export class FeatureService extends Service implements FtaiFeatures {
  constructor(ctx: Context, private readonly platform: FeaturePlatform) { super(ctx, 'ftaiFeatures') }
  // 必须是原型方法：Cordis 才会把 ctx 切成调用方，注册随调用方的停用/热替换撤销。
  register(feature: FeatureDefinition) {
    return this.ctx.effect(() => this.platform.registry.register(feature, this.ctx.fiber.name), `ftaiFeatures.register(${feature.id})`)
  }
  createMessageScope(resources: FeatureMessages): MessageScope {
    const local = createMessages(this.platform.messages.getSnapshot().preference)
    // SDK 保持框架无关的消息树形状；Intlify 的递归值类型只在应用适配层收窄。
    const scope = local.scope(resources as MessageResources)
    this.ctx.effect(() => {
      const unsubscribe = this.platform.messages.subscribe(() => local.apply(this.platform.messages.getSnapshot().preference))
      return () => { unsubscribe(); local.dispose() }
    }, 'ftaiFeatures.messages')
    return scope
  }
  invalidate() { this.platform.registry.invalidate() }
}
