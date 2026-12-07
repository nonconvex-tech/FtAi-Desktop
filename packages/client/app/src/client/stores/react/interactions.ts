import { createStore } from 'zustand/vanilla'
import type { ApprovalDecision, PermissionMode } from '@/types'
import type {
  ApprovalGrant,
  ChatInteractionRequest,
  ChatQuestionRequest,
  ChatService,
} from '@/services/chat.service'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import {
  createQuestionForm,
  type QuestionForm,
  type QuestionResolution,
} from './question-form'

const INTERACTION_TIMEOUT_MS = 240_000
type InteractionService = Pick<
  ChatService,
  | 'onInteractionRequest'
  | 'onInteractionResolved'
  | 'respondApproval'
  | 'answerQuestion'
>
interface InteractionHost {
  allowsSession?(sessionId: string): boolean
  routingReady?(): boolean
  permissionMode(sessionId: string): PermissionMode | undefined
  attachQuestion(request: ChatQuestionRequest): boolean
  /** 会话的运行流还没接上流式消息（启动或重载后刚开始补跟）：这时挂不上的提问要等，不能当成无处展示。 */
  awaitsRun?(sessionId: string): boolean
  resolveQuestion(
    request: ChatQuestionRequest,
    resolution: QuestionResolution,
  ): void
  /** 答复没送到：撤销 {@link resolveQuestion} 记下的结果，提问回到待答。 */
  reopenQuestion?(request: ChatQuestionRequest): void
  notifyApproval(sessionId: string): Promise<unknown>
}

/** 应用拥有唯一队列与计时器；页面只呈现当前会话，不因切页撤销宿主请求。 */
export function createInteractions(
  service: InteractionService,
  host?: InteractionHost,
) {
  const lifetime = createLifetime((error) =>
    logger.error('[react:interactions] cleanup failed', error),
  )
  const store = createStore<{
    requests: readonly ChatInteractionRequest[]
    responding: ReadonlySet<string>
    /** 上一次答复没送到、放回来等用户再答的请求 id（远程设备断开时会这样）。 */
    failed: ReadonlySet<string>
    forms: ReadonlyMap<ChatQuestionRequest, QuestionForm>
  }>(() => ({ requests: [], responding: new Set(), failed: new Set(), forms: new Map() }))
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const drivers = new Set<(sessionId: string) => boolean>()
  const routedQuestions = new WeakSet<ChatQuestionRequest>()
  // 同 id 的新请求可以在旧答复进行中到达；以对象所有权隔离，旧 finally 不释放新一代标记。
  const responding = new Set<ChatInteractionRequest>()
  // 答复进行中宿主撤回（或别处答掉）了的请求：答复失败也不放回来
  const settled = new WeakSet<ChatInteractionRequest>()
  let connected = false

  function clearTimer(id: string) {
    clearTimeout(timers.get(id))
    timers.delete(id)
  }
  function remove(request: ChatInteractionRequest) {
    clearTimer(request.id)
    store.setState((state) => {
      const forms = new Map(state.forms)
      if (request.type === 'question') forms.delete(request)
      const failed = new Set(state.failed)
      failed.delete(request.id)
      return {
        requests: state.requests.filter((item) => item !== request),
        failed,
        forms,
      }
    })
  }
  /**
   * 答复没送到，宿主还在等：卡片放回队首并标上「没送出去」，用户可以再答。提问的草稿留着，消息里的提问卡回到待答。
   * 不再起四分钟的超时：自动拒绝同样会送不到，卡片留到用户再答或宿主撤回。宿主已经重推了同一个请求时不重复放。
   */
  function restore(request: ChatInteractionRequest, form: QuestionForm | undefined) {
    if (store.getState().requests.some((item) => item.id === request.id)) return
    store.setState((state) => ({
      requests: [request, ...state.requests],
      failed: new Set(state.failed).add(request.id),
      forms: request.type === 'question' ? new Map(state.forms).set(request, form ?? createQuestionForm(request.questions)) : state.forms,
    }))
    if (request.type === 'question') host?.reopenQuestion?.(request)
  }
  function discard(id: string) {
    for (const item of responding) if (item.id === id) settled.add(item)
    const request = store.getState().requests.find((item) => item.id === id)
    if (!request) return
    remove(request)
    if (request.type === 'question')
      host?.resolveQuestion(request, { decided: true, interrupted: true })
    logger.info('[react:interactions] withdrawn', {
      id,
      sessionId: request.sessionId,
    })
  }
  async function respond(
    request: ChatInteractionRequest,
    run: () => Promise<void>,
    resolution?: QuestionResolution,
  ) {
    if (
      lifetime.disposed ||
      responding.has(request) ||
      !store.getState().requests.includes(request)
    )
      return
    const form = request.type === 'question' ? store.getState().forms.get(request) : undefined
    remove(request)
    responding.add(request)
    store.setState({
      responding: new Set([...responding].map((item) => item.id)),
    })
    if (request.type === 'question' && resolution)
      host?.resolveQuestion(request, resolution)
    try {
      await run()
    } catch (error) {
      if (!lifetime.disposed) {
        logger.error('[react:interactions] response failed', {
          id: request.id,
          type: request.type,
          error,
        })
        if (!settled.has(request)) restore(request, form)
      }
    } finally {
      responding.delete(request)
      if (!lifetime.disposed)
        store.setState({
          responding: new Set([...responding].map((item) => item.id)),
        })
    }
  }
  // 组件传请求对象，避免旧事件处理器误答同 id 的新请求；id 入口供会话级编排使用。
  function find(target: string | ChatInteractionRequest) {
    return store
      .getState()
      .requests.find((item) =>
        typeof target === 'string' ? item.id === target : item === target,
      )
  }
  function approve(
    target: string | ChatInteractionRequest,
    decision: ApprovalDecision,
    grant?: ApprovalGrant,
  ): Promise<void> {
    const request = find(target)
    if (request?.type !== 'approval') return Promise.resolve()
    if (decision === 'cancel') {
      // 与旧会话行为一致，中断一张审批时同时取消本会话已排队的审批，不影响其他会话。
      for (const queued of store.getState().requests)
        if (
          queued !== request &&
          queued.type === 'approval' &&
          queued.sessionId === request.sessionId
        )
          void respond(queued, () =>
            service.respondApproval(queued.id, 'cancel'),
          )
    }
    return respond(request, () =>
      service.respondApproval(request.id, decision, grant),
    )
  }
  function answer(
    target: string | ChatInteractionRequest,
    answers: Record<string, string[]> | null,
    interrupted = false,
  ): Promise<void> {
    const request = find(target)
    return request?.type === 'question'
      ? respond(request, () => service.answerQuestion(request.id, answers), {
          decided: true,
          ...(answers === null
            ? { interrupted, continued: !interrupted }
            : { answers: structuredClone(answers) }),
        })
      : Promise.resolve()
  }
  function driven(sessionId: string) {
    for (const driver of drivers)
      try {
        if (driver(sessionId)) return true
      } catch (error) {
        logger.error('[react:interactions] driver failed', { sessionId, error })
      }
    return false
  }
  function routeQuestion(request: ChatQuestionRequest & { type: 'question' }) {
    if (
      !host ||
      routedQuestions.has(request) ||
      host.routingReady?.() === false
    )
      return
    routedQuestions.add(request)
    // 启动水合/插件 setup 未结束前暂存请求，不能拿尚未到齐的会话与驱动目录替用户空答。
    if (host.attachQuestion(request) || driven(request.sessionId)) return
    // 启动或重载后宿主先重推待答的提问，运行流随后才补跟上：运行流还在接的先不路由，
    // 接上流式消息后由 routeQuestions 再挂；一直接不上的由四分钟超时兜底按未答关闭。
    if (host.awaitsRun?.(request.sessionId)) {
      routedQuestions.delete(request)
      return
    }
    // 插件发起的提问可以不在一轮里，本来就没有流式消息可挂：只在浮层显示，等用户回答或四分钟超时，不替用户空答
    if (request.standalone) return
    void answer(request, null)
  }
  function receive(request: ChatInteractionRequest) {
    if (lifetime.disposed || host?.allowsSession?.(request.sessionId) === false) return
    const old = store.getState().requests.find((item) => item.id === request.id)
    const position = old
      ? store.getState().requests.indexOf(old)
      : store.getState().requests.length
    // 同一请求的重复推送保留草稿、顺序与原到期时刻，不能不断续期四分钟等待。
    if (old && JSON.stringify(old) === JSON.stringify(request)) return
    if (old) discard(old.id)
    store.setState((state) => ({
      requests: [
        ...state.requests.slice(0, position),
        request,
        ...state.requests.slice(position),
      ],
      forms:
        request.type === 'question'
          ? new Map(state.forms).set(
              request,
              createQuestionForm(request.questions),
            )
          : state.forms,
    }))
    if (request.type === 'approval') {
      if (host?.permissionMode(request.sessionId) === 'full' && !request.explicitUserConsent) {
        void approve(request, 'accept')
        return
      }
      void host
        ?.notifyApproval(request.sessionId)
        .catch((error) =>
          logger.warn('[react:interactions] notification failed', error),
        )
    } else routeQuestion(request)
    if (!store.getState().requests.includes(request)) return
    timers.set(
      request.id,
      setTimeout(() => {
        timers.delete(request.id)
        logger.info('[react:interactions] timed out', {
          id: request.id,
          sessionId: request.sessionId,
          type: request.type,
        })
        if (request.type === 'approval') void approve(request, 'decline')
        else void answer(request, null)
      }, INTERACTION_TIMEOUT_MS),
    )
  }
  function dispose() {
    if (lifetime.disposed) return
    lifetime.dispose()
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    drivers.clear()
    responding.clear()
    // 卸载只清本地资源，不发审批决定或把提问标成用户未答。
    store.setState({ requests: [], responding: new Set(), failed: new Set(), forms: new Map() })
  }
  return {
    store,
    approve,
    answer,
    routeQuestions() {
      if (lifetime.disposed) return
      for (const request of store.getState().requests)
        if (request.type === 'question') routeQuestion(request)
    },
    updateForm(
      request: ChatQuestionRequest,
      update: (form: QuestionForm) => QuestionForm,
    ) {
      const form = store.getState().forms.get(request)
      if (lifetime.disposed || !form) return
      store.setState((state) => ({
        forms: new Map(state.forms).set(request, update(form)),
      }))
    },
    addDriver(driver: (sessionId: string) => boolean) {
      if (lifetime.disposed) return () => {}
      drivers.add(driver)
      return () => {
        drivers.delete(driver)
      }
    },
    dismissSession(sessionId: string) {
      for (const request of [...store.getState().requests])
        if (request.sessionId === sessionId) {
          if (request.type === 'approval') void approve(request, 'cancel')
          else void answer(request, null, true)
        }
    },
    /** full 由显式设置操作触发；慢目录回显不能替用户放行尚待审查的请求，需要明确用户确认的审批也不得自动放行。 */
    acceptSessionApprovals(sessionId: string) {
      for (const request of [...store.getState().requests])
        if (request.sessionId === sessionId && request.type === 'approval' && !request.explicitUserConsent)
          void approve(request, 'accept')
    },
    connect() {
      if (connected || lifetime.disposed) return
      connected = true
      try {
        lifetime.add(service.onInteractionRequest(receive))
        lifetime.add(
          service.onInteractionResolved((id) => {
            if (!lifetime.disposed) discard(id)
          }),
        )
      } catch (error) {
        dispose()
        throw error
      }
    },
    dispose,
  }
}
