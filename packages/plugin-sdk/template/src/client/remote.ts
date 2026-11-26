import type { Greeting } from '@ftai-example/hello-plugin/types'

export type GreetingPort = (name: string) => Promise<Greeting>
export interface GreetingSnapshot {
  readonly ready: boolean
  readonly pending: boolean
  readonly failed: boolean
  readonly result: Greeting | null
}

/** 状态属于本次 apply；命名空间重挂或撤销后，旧请求的结果不再交给当前界面。 */
export function createGreeting() {
  const listeners = new Set<() => void>()
  let snapshot: GreetingSnapshot = { ready: false, pending: false, failed: false, result: null }
  let owner: { call: GreetingPort } | undefined
  let alive = true
  const publish = (next: GreetingSnapshot) => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      if (!alive) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    bind(call: GreetingPort) {
      if (!alive) return () => {}
      const registration = { call }
      owner = registration
      publish({ ...snapshot, ready: true, pending: false, failed: false })
      return () => {
        if (!alive || owner !== registration) return
        owner = undefined
        publish({ ...snapshot, ready: false, pending: false })
      }
    },
    async greet(name: string): Promise<boolean> {
      const request = owner
      if (!alive || !request || snapshot.pending) return false
      publish({ ...snapshot, pending: true, failed: false })
      try {
        const result = await request.call(name)
        if (!alive || owner !== request) return false
        publish({ ready: true, pending: false, failed: false, result })
        return true
      } catch {
        if (alive && owner === request) publish({ ...snapshot, pending: false, failed: true })
        return false
      }
    },
    dispose() { alive = false; owner = undefined; listeners.clear() },
  }
}
export type GreetingState = ReturnType<typeof createGreeting>
