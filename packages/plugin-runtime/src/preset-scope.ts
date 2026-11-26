/**
 * 插件做在 Agent 预设上的注册（`ctx.agentPresets.register` 的 `plugins`）：预设的插件
 * 挂在一个标了预设 id 的 fiber 下面，在它和它下面的作用域里做的注册与监听，交给宿主时带上这个 id，宿主只在这个预设的会话上生效。
 * @module
 */
import type { Context } from 'cordis'

/** 预设作用域的 fiber → 预设 id。 */
const presetFibers = new WeakMap<object, string>()

/** 把这个作用域标成预设的（预设插件的父 fiber）。 */
export function markPreset(ctx: Context, preset: string): void {
  presetFibers.set(ctx.fiber, preset)
}

/** 调用者所在的预设：沿 fiber 往上找，第一个标过的；不在预设里时为 undefined。 */
export function presetOf(ctx: Context): string | undefined {
  let fiber = ctx.fiber
  for (;;) {
    const preset = presetFibers.get(fiber)
    if (preset !== undefined) return preset
    const parent = fiber.parent.fiber
    if (parent === fiber) return undefined
    fiber = parent
  }
}
