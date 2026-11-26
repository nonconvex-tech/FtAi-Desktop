import { createStore } from 'zustand/vanilla'
import type { Message } from '@/types'

/** 没有加载过消息的会话统一返回这一份空数组，订阅者拿到的引用稳定。 */
export const NO_MESSAGES: readonly Message[] = Object.freeze([])

interface SessionMessagesState {
  /** 已发布给界面的各会话消息；没加载过的会话不在其中。 */
  messages: ReadonlyMap<string, readonly Message[]>
}

/** 合帧写入在页面进入后台（rAF 停摆）时的发布间隔上限。 */
const BACKGROUND_FLUSH_MS = 100

/**
 * 会话消息单独放在这个 store，不挂在会话对象上：流式输出每个增量都要写消息，只看会话元数据的订阅者
 * （侧栏、搜索、导航历史、设置页）不能因此被唤醒。
 *
 * 写入立即生效，{@link get} 总是拿到最新值。合帧的写入（正文、思考增量）对界面的发布每帧最多一次；
 * 页面在后台时 rAF 停摆，由定时器兜底。不合帧的写入先把积压的一起发布，界面看到的先后顺序与写入一致。
 */
export function createSessionMessages() {
  const store = createStore<SessionMessagesState>(() => ({ messages: new Map() }))
  let pending: Map<string, readonly Message[]> | undefined
  let frame: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame)
    clearTimeout(timer)
    frame = timer = undefined
  }
  function publish() {
    cancel()
    if (!pending) return
    const messages = new Map(store.getState().messages)
    for (const [id, list] of pending) messages.set(id, list)
    pending = undefined
    store.setState({ messages })
  }
  function schedule() {
    if (timer !== undefined) return
    if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(publish)
    timer = setTimeout(publish, BACKGROUND_FLUSH_MS)
  }

  return {
    store,
    get(id: string): readonly Message[] {
      return pending?.get(id) ?? store.getState().messages.get(id) ?? NO_MESSAGES
    },
    /** `batch` 为真时延到下一帧发布；同一帧里的多次写入合成一次界面更新。 */
    set(id: string, messages: readonly Message[], batch = false) {
      (pending ??= new Map()).set(id, messages)
      if (batch) schedule()
      else publish()
    },
    /** 会话被移除后丢掉它的消息（含还没发布的）。 */
    remove(ids: ReadonlySet<string>) {
      for (const id of ids) pending?.delete(id)
      const current = store.getState().messages
      if (![...ids].some(id => current.has(id))) return
      const messages = new Map(current)
      for (const id of ids) messages.delete(id)
      store.setState({ messages })
    },
    flush: publish,
    dispose: cancel,
  }
}
export type SessionMessages = ReturnType<typeof createSessionMessages>
