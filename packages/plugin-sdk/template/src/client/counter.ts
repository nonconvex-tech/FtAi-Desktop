import type { AppPreferences } from '@ftai/plugin-sdk/app'

export interface CounterSnapshot { readonly count: number; readonly failed: boolean }
export type Counter = ReturnType<typeof createCounter>

/** 每次 apply 独立一份状态；组件只订阅，StrictMode 不重复读取本机偏好。 */
export function createCounter(saved: AppPreferences, invalidate: () => void) {
  const listeners = new Set<() => void>()
  let state: CounterSnapshot = { count: 0, failed: false }
  let alive = true, edited = false, revision = 0
  let writes = Promise.resolve()
  function notify() {
    for (const listener of listeners) listener()
    invalidate()
  }
  function increment() {
    if (!alive) return
    edited = true
    const version = ++revision, count = state.count + 1
    state = { count, failed: false }
    notify()
    // 已发出的保存不能中断；顺序写入，撤销后跳过尚未开始的写入，旧失败不覆盖新操作。
    writes = writes.then(async () => { if (alive) await saved.set('count', count) }).catch(() => {
      if (alive && version === revision) { state = { ...state, failed: true }; notify() }
    })
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      if (!alive) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    increment,
    start() {
      let active = true
      // 启动钩子由应用运行时持有；慢读取不盖掉用户操作或已经撤销的这一代。
      void saved.get('count', 0).then(value => {
        if (active && alive && !edited && typeof value === 'number' && Number.isFinite(value)) {
          state = { count: value, failed: false }
          notify()
        }
      }).catch(() => {})
      return () => { active = false }
    },
    dispose() { alive = false; listeners.clear() },
  }
}
