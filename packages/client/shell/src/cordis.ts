/**
 * 插件宿主的 Cordis 实现与渲染器的挂载。平台 Cordis 是上游 `cordis`，必须与插件同一份：插件与应用的产物都把它留作
 * `require`，由启动壳的平台模块表给出（main.ts）。
 */
import { Context, type Plugin } from 'cordis'
import { RENDERER_SERVICE, type Activation, type MountGate, type PluginHost } from './entries.ts'

/** 渲染器：把应用挂到容器上，返回卸载函数；由 `@ftai/client-app` 提供。 */
export interface UiRenderer {
  mount(container: HTMLElement): () => void
}

declare module 'cordis' {
  interface Context {
    uiRenderer: UiRenderer
  }
}

/** Fiber 的状态：`PENDING` 是在等服务，`LOADING` 是插件正在启动（Cordis 的 FiberState 是 const enum，跨包不能按名引用）。 */
const PENDING = 0
const LOADING = 1

/** 在根上下文里激活插件。插件启动出错时撤销它的实例再拒绝，下次对账重试时不会叠出两份。 */
export function cordisHost(root: Context): PluginHost {
  return {
    async activate(_id, plugin): Promise<Activation> {
      const fiber = root.plugin(plugin as Plugin)
      try {
        await fiber
      } catch (error) {
        await fiber.dispose()
        throw error
      }
      return {
        pending: () => [PENDING, LOADING].includes(fiber.state as number),
        // 这一行自己提供的服务记在它的 fiber 上（`provisions`，撤销时清掉）
        provides: service => [...fiber.provisions].some(impl => impl.name === service),
        dispose: () => fiber.dispose(),
      }
    },
  }
}

/**
 * 渲染器的挂载：渲染器提供了、且没有对账在进行时挂上，提供方撤销时卸载（{@link MountGate}，顺序见 entries.ts 的文件头）。
 * 替换应用时先卸载旧的、再撤销插件，新的等这一轮的行都激活之后挂上，页面不刷新。初次启动算一轮，调用方在启动成功后
 * `release`，免得应用挂上后插件的功能一个个冒出来。
 */
export class RendererMount implements MountGate {
  /** 进行中的对账数，初次启动算一个。 */
  private holds = 1
  private renderer: UiRenderer | undefined
  private unmount: (() => void) | undefined

  constructor(root: Context, private readonly container: HTMLElement) {
    root.inject([RENDERER_SERVICE], ctx => {
      this.renderer = ctx.uiRenderer
      this.flush()
      ctx.effect(() => () => {
        this.renderer = undefined
        this.detach()
      }, 'shell: mount the application')
    })
  }

  hold(): void {
    this.holds += 1
  }

  release(): void {
    this.holds -= 1
    this.flush()
  }

  beforeDispose(activations: readonly Activation[]): void {
    if (activations.some(activation => activation.provides(RENDERER_SERVICE))) this.detach()
  }

  private detach(): void {
    const unmount = this.unmount
    this.unmount = undefined
    unmount?.()
  }

  private flush(): void {
    if (this.holds > 0 || this.renderer === undefined || this.unmount !== undefined) return
    this.unmount = this.renderer.mount(this.container)
  }
}
