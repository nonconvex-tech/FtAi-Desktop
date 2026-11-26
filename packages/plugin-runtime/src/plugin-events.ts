/**
 * 只发给一个插件自己的事件（`domain/changed`、`settings/document-updated`）。这两个事件说的是这个插件私有的数据，不走 cordis 的
 * 全局广播：runner 接管这两个名字的 `ctx.on`，按插件记下监听者。别的插件听不到，`ctx.emit` 也造不出来。
 */
type Listener = (...args: any[]) => unknown

export const OWN_EVENTS: ReadonlySet<string> = new Set(['domain/changed', 'settings/document-updated'])

export class PluginEvents {
  private readonly listeners = new Map<string, Set<Listener>>()

  /** 返回撤销函数，由调用方挂在监听者的作用域上。 */
  listen(plugin: string, event: string, listener: Listener): () => void {
    const key = `${plugin}\0${event}`
    let listeners = this.listeners.get(key)
    if (listeners === undefined) this.listeners.set(key, listeners = new Set())
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  /** 这是落盘之后的通知，写入已经算数：监听者出错只记日志，不影响写入，也不影响别的监听者。 */
  emit(plugin: string, event: string, ...args: unknown[]): void {
    for (const listener of [...this.listeners.get(`${plugin}\0${event}`) ?? []]) {
      try {
        const result = listener(...args)
        if (result instanceof Promise) result.catch((error: unknown) => { console.error(`[plugin-runtime] ${event} listener failed:`, error) })
      } catch (error) {
        console.error(`[plugin-runtime] ${event} listener failed:`, error)
      }
    }
  }
}
