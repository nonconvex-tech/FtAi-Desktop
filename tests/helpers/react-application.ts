import { vi } from 'vitest'
import { createApplicationFixture, createChannel } from './application-fixture'
// node 环境没有 requestAnimationFrame，内置浏览器按帧合并落点重算时要用，补一对替身（见文件说明）。
import './animation-frame'
export { deferred, hostSession, browserCall, approval, question } from './application-fixture'

/** 单测显式注入 spy；局部浏览器夹具复用同一组端口形状，但不带 Vitest 运行时。 */
export const applicationFixture = () => createApplicationFixture(vi.fn)
export function channel<Args extends unknown[]>(name: string, trace: string[], initial?: Args) {
  return createChannel<Args>(vi.fn, name, trace, initial)
}
