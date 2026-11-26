/**
 * 浏览器一半：启动壳在全部客户端插件激活后调用 `ctx.uiRenderer.mount(container)`，
 * 唯一应用入口为 React；mount 同步返回卸载函数，应用与连接随这一代客户端撤销。
 *
 * 插件本身是 default 导出；具名导出是应用给插件的组件与接口（`@ftai/plugin-sdk/app` 的实现见 public-api.ts，
 * 只给一方插件的 `@ftai/plugin-sdk-internal/app` 的实现见 internal-api.ts）。插件经模块表请求同一应用行。
 * 启动壳取 `exports.default ?? exports`，所以具名导出不会被当作插件声明解析。
 * @module @ftai/client-app/client
 */
import type { Context } from 'cordis'
import { createAppRenderer } from '@/main-react'
import { releaseRustClient } from '@/services'
import { provideRustPluginRemotes } from '@/services/rust/plugin-remote.rust'
import { createFeaturePlatform, FeatureService } from './feature-service.ts'

export * from './public-api.ts'
export * from './internal-api.ts'

/**
 * 应用自己提供 Rust remote 桥。
 * 服务层的连接属于本行这一次物化，随本行撤销结束；不能等待已经退出的 dsh 服务。
 */
function apply(ctx: Context): void {
  // 最先登记：撤销时 Cordis 按登记的逆序开始，桥与功能注册先撤，最后关掉这一代的连接与常驻订阅
  ctx.effect(() => releaseRustClient, 'rust host client')
  provideRustPluginRemotes(ctx)
  const platform = createFeaturePlatform()
  ctx.effect(() => () => platform.dispose(), 'React feature platform')
  new FeatureService(ctx, platform)
  const renderer = createAppRenderer(platform)
  // 卸载与插件热替换都要释放根；mount 返回的清理和插件清理可以安全重复调用。
  ctx.effect(() => () => renderer.dispose(), 'React renderer')
  ctx.reflect.provide('uiRenderer', renderer)
}

export default { name: '@ftai/client-app', apply }
