type Listener = EventListenerOrEventListenerObject
interface Registration {
  target: WeakRef<EventTarget>
  listener: WeakRef<Listener>
  type: string
  capture: boolean
}

/**
 * ReactDOM 18 的委托监听属于运行时，不随 root.unmount() 撤销。
 * 只记录根、Portal 容器和文档上的 ReactDOM 监听；普通节点仍随 DOM 回收，弱引用不延长它们的寿命。
 * 构建适配直接调用这里，不改写 EventTarget/页面方法，也不读取 React 的私有标记。
 */
export function createRuntimeEvents() {
  const owned = new WeakSet<EventTarget>()
  const registrations = new Set<Registration>()
  let closed = false
  const captureOf = (options?: boolean | EventListenerOptions) => typeof options === 'boolean' ? options : !!options?.capture
  function known(target: EventTarget) {
    return owned.has(target) || (typeof window !== 'undefined' && target === window)
  }
  return {
    own(target: unknown) {
      if (closed) throw new DOMException('React runtime released', 'AbortError')
      if (!target || typeof target !== 'object' || !('addEventListener' in target)) return
      owned.add(target as EventTarget)
      const doc = (target as Node).ownerDocument
      if (doc) owned.add(doc)
    },
    add(target: EventTarget, type: string, listener: Listener | null, options?: boolean | AddEventListenerOptions) {
      // 旧运行时迟到的提交不能在撤销后重新留下监听。
      if (closed) return
      target.addEventListener(type, listener, options)
      if (!listener || !known(target)) return
      const capture = captureOf(options)
      for (const entry of registrations) {
        if (!entry.target.deref() || !entry.listener.deref()) registrations.delete(entry)
        else if (entry.target.deref() === target && entry.listener.deref() === listener && entry.type === type && entry.capture === capture) return
      }
      registrations.add({ target: new WeakRef(target), listener: new WeakRef(listener), type, capture })
    },
    remove(target: EventTarget, type: string, listener: Listener | null, options?: boolean | EventListenerOptions) {
      target.removeEventListener(type, listener, options)
      for (const entry of registrations) if (entry.target.deref() === target && entry.listener.deref() === listener && entry.type === type && entry.capture === captureOf(options)) registrations.delete(entry)
    },
    dispose() {
      if (closed) return
      closed = true
      for (const entry of registrations) {
        const target = entry.target.deref(), listener = entry.listener.deref()
        if (target && listener) target.removeEventListener(entry.type, listener, entry.capture)
      }
      registrations.clear()
    },
  }
}

/** 一份物化的提供方拥有一份登记表；模块随提供方换代，不跨代共享。 */
export const runtimeEvents = createRuntimeEvents()
