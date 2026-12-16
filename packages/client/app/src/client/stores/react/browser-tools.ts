import { createStore } from 'zustand/vanilla'
import type { BrowserCallFrame, BrowserToolBridge, BrowserToolOutcome } from '@/services/browser-tool-bridge.service'
import { chatTurnId } from '@/services/chat.service'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'

/** 执行器由拥有浏览器标签与 Chrome 上下文的状态模块交付，不能由视图在 render 中建立。 */
export interface BrowserToolExecutor {
  execute(frame: BrowserCallFrame, signal: AbortSignal): Promise<BrowserToolOutcome>
  /** `completed`：这一轮正常做完；用户停止、出错、宿主退出时为 false。 */
  finishTurn(sessionId: string, turnId: string, completed: boolean): void
  reset(): void
}

type ExecutionBridge = Pick<BrowserToolBridge, 'onCall' | 'onCancel' | 'onTurnEnd' | 'onReset' | 'complete'>

/**
 * 桥先于任何轮次订阅。它只编排调用生命周期，具体执行继续使用服务层的浏览器后端。
 * F2 尚未交付标签/轮次状态时不开放执行；意外收到调用也立即交回失败，不让宿主无限等待。
 */
export function createBrowserTools(bridge: ExecutionBridge) {
  const lifetime = createLifetime(error => logger.error('[react:browser] cleanup failed', error))
  const store = createStore(() => ({ executorReady: false, running: 0 }))
  const running = new Map<string, { controller: AbortController; sessionId: string; turnId: string }>()
  let binding: { executor: BrowserToolExecutor } | undefined
  let connected = false

  function cancel(callId: string) {
    running.get(callId)?.controller.abort()
    running.delete(callId)
    store.setState({ running: running.size })
  }
  function reset() {
    for (const call of running.values()) call.controller.abort()
    running.clear()
    store.setState({ running: 0 })
    try { binding?.executor.reset() } catch (error) { logger.error('[react:browser] reset failed', error) }
  }
  async function run(frame: BrowserCallFrame) {
    // 同一次调用不会交给两个执行器；reset、卸载或换代后旧结果不再交回宿主。
    if (lifetime.disposed || running.has(frame.callId)) return
    const owner = binding?.executor
    const call = { controller: new AbortController(), sessionId: frame.sessionId, turnId: chatTurnId(frame.sessionId, frame.turn) }
    running.set(frame.callId, call)
    store.setState({ running: running.size })
    let outcome: BrowserToolOutcome
    try {
      outcome = owner
        ? await owner.execute(frame, call.controller.signal)
        : { kind: 'error', source: 'tool', code: 'unavailable' }
    } catch (error) {
      if (!lifetime.disposed && !call.controller.signal.aborted) logger.error('[react:browser] call failed', { callId: frame.callId, tool: frame.tool, error })
      outcome = { kind: 'error', source: 'tool', code: 'command_failed' }
    }
    // signal 是协作取消：不支持 AbortSignal 的底层 IO 可能仍在收尾，但不能再提交旧结果。
    if (!lifetime.disposed && !call.controller.signal.aborted && running.get(frame.callId) === call) {
      running.delete(frame.callId)
      store.setState({ running: running.size })
      await bridge.complete(frame.callId, outcome)
    }
  }
  function finishTurn(sessionId: string, turn: number, completed: boolean) {
    const turnId = chatTurnId(sessionId, turn)
    for (const [id, call] of running) if (call.sessionId === sessionId && call.turnId === turnId) cancel(id)
    try { binding?.executor.finishTurn(sessionId, turnId, completed) } catch (error) { logger.error('[react:browser] turn cleanup failed', error) }
  }

  function dispose() {
    if (lifetime.disposed) return
    lifetime.dispose()
    reset()
    binding = undefined
    store.setState({ executorReady: false })
  }

  return {
    store,
    /** 返回执行器所有者的撤销函数；旧所有者迟到的撤销不影响新执行器。 */
    attach(next: BrowserToolExecutor) {
      if (lifetime.disposed) {
        // 执行器也可能异步准备完成；应用已经离开时立即归还资源，不能留下无所有者的后台状态。
        try { next.reset() } catch (error) { logger.error('[react:browser] late executor cleanup failed', error) }
        return () => {}
      }
      reset()
      // 包一层作代际令牌：同一个执行器对象重挂时，旧的撤销函数靠对象身份认出自己已过期，不会释放新一代。
      const owner = { executor: next }
      binding = owner
      store.setState({ executorReady: true })
      return () => {
        if (binding !== owner) return
        reset()
        binding = undefined
        store.setState({ executorReady: false })
      }
    },
    connect() {
      if (connected || lifetime.disposed) return
      connected = true
      try {
        lifetime.add(bridge.onCall(frame => { void run(frame).catch(error => {
          if (!lifetime.disposed) logger.error('[react:browser] delivery failed', error)
        }) }))
        lifetime.add(bridge.onCancel(id => { if (!lifetime.disposed) cancel(id) }))
        lifetime.add(bridge.onTurnEnd((sessionId, turn, completed) => { if (!lifetime.disposed) finishTurn(sessionId, turn, completed) }))
        lifetime.add(bridge.onReset(() => { if (!lifetime.disposed) reset() }))
      } catch (error) {
        dispose()
        throw error
      }
    },
    dispose,
  }
}
