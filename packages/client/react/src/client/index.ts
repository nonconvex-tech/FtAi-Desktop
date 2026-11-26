/** 提供方集中打包运行时；default 插件持有这一代 ReactDOM 的原生事件委托。 */
import type { Context } from 'cordis'
import * as React from 'react'
import * as JsxRuntime from 'react/jsx-runtime'
import * as JsxDevRuntime from 'react/jsx-dev-runtime'
import * as ReactDOM from 'react-dom'
import * as ReactDOMClient from 'react-dom/client'
import { runtimeEvents } from './dom-events.ts'

/** 入口先标记容器，异步提交及 Portal 挂载时产生的原生委托也能归到本代。 */
function ownsContainer<F extends (...args: never[]) => unknown>(fn: F, index: number): F {
  const wrapped = (...args: Parameters<F>): ReturnType<F> => {
    runtimeEvents.own(args[index])
    return Reflect.apply(fn, undefined, args) as ReturnType<F>
  }
  return wrapped as F
}

const client = {
  ...ReactDOMClient,
  createRoot: ownsContainer(ReactDOMClient.createRoot, 0),
  hydrateRoot: ownsContainer(ReactDOMClient.hydrateRoot, 0),
}
const dom = {
  ...ReactDOM,
  createPortal: ownsContainer(ReactDOM.createPortal, 1),
  // 兼容 ReactDOM 18 尚带着的旧出口，根创建统一转到公开的 client 入口。
  createRoot: client.createRoot,
  hydrateRoot: client.hydrateRoot,
  render: ownsContainer(ReactDOM.render, 1),
  hydrate: ownsContainer(ReactDOM.hydrate, 1),
}

export const modules = {
  react: React,
  'react/jsx-runtime': JsxRuntime,
  'react/jsx-dev-runtime': JsxDevRuntime,
  'react-dom': { ...dom, default: dom },
  'react-dom/client': { ...client, default: client },
}
export default {
  name: '@ftai/client-react',
  apply(ctx: Context): void {
    // 加载器先卸载应用、再逆依赖撤销提供方；此时根的组件 effect 已清理，再撤销原生委托。
    ctx.effect(() => () => runtimeEvents.dispose(), 'ReactDOM native events')
  },
}
