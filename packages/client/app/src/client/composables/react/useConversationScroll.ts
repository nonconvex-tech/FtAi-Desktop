import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import type { ReactWorkspace } from '@/stores/react/workspace'
import {
  isAtConversationBottom,
  nextStickAfterScroll,
  resolveRestoreTarget,
  type ScrollAnchor,
} from '@/lib/conversation-scroll'

/** 首次绘制后无尺寸变化的静默收口窗口（毫秒）。 */
const SETTLE_QUIET_MS = 300
/** 还原阶段最长兜底时长（毫秒），避免长流式会话无限延长还原期。 */
const SETTLE_MAX_MS = 1200
/** 消息区内点击/按键展开收起卡片后的静默窗口（毫秒）：期间纯布局尺寸变化不拉回底部。 */
const CARD_TOGGLE_GUARD_MS = 600

/** 可以滚过去的目标：元素，或一段文字（Range）。 */
export type ScrollTarget = Pick<Element, 'getBoundingClientRect'>

/** 找到当前视口顶部最靠上的直接子消息节点，记录其 id 与消息内偏移量（二分查找，O(log N)）。 */
function captureMessageAnchor(element: HTMLElement, body: HTMLElement): ScrollAnchor | undefined {
  const children = body.children
  if (!children.length) return undefined
  const hostTop = element.getBoundingClientRect().top
  let low = 0
  let high = children.length - 1
  let hit = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    const rect = children[mid]!.getBoundingClientRect()
    if (rect.bottom > hostTop + 1) {
      hit = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  for (let index = hit; hit >= 0 && index < children.length; index += 1) {
    const node = children[index] as HTMLElement
    const messageId = node.dataset?.messageId
    if (messageId) {
      return { messageId, offset: Math.max(0, hostTop - node.getBoundingClientRect().top) }
    }
  }
  return undefined
}

/** 根据消息 id 在内容列直接子节点中查找对应消息元素。 */
function findMessageNode(body: HTMLElement, messageId: string): HTMLElement | null {
  const children = body.children
  for (let index = 0; index < children.length; index += 1) {
    const node = children[index] as HTMLElement
    if (node.dataset?.messageId === messageId) return node
  }
  return null
}

/**
 * 对话滚动状态机：
 * - 贴底跟随与用户主动上滚阅读是两种互斥状态；不提供「回到底部」按钮。
 * - 贴底态不保存像素位置（清为 undefined），切回永远直达最新消息；
 * - 主动上滚阅读态仅在内存记录临时位置（优先消息锚点 + 像素兜底），离开超过 10 分钟或期间有新回复/新内容时自动失效并归底。
 * - 贴底时只在 followKey 变化（消息进展或底部留白变了）或图片加载完成时滚到底；用户展开、收起卡片引起的尺寸变化不拉动视图。
 * - 返回 `jump` 把指定元素或文字滚到视口顶部或居中（停稳后回调 onArrive，途中被用户滚动打断则不回调；`instant` 不走平滑滚动，刚打开的
 *   会话直接落到位置上），供消息导航条、引用跳转与搜索命中的定位用，
 *   返回 `interrupt` 供自绘滚动条拖拽等非滚轮手势立即退出还原/跳转状态。
 */
export function useConversationScroll(
  host: RefObject<HTMLDivElement>,
  content: RefObject<HTMLDivElement>,
  workspace: ReactWorkspace,
  sessionId: string | null,
  historyLoaded: boolean,
  contentKey: string,
  followKey: string,
  lastUserId?: string,
  rememberPosition = true,
  paused = false,
) {
  const values = useRef({ sessionId, historyLoaded, contentKey, followKey, lastUserId, paused })
  values.current = { sessionId, historyLoaded, contentKey, followKey, lastUserId, paused }
  const reveal = useRef<(target: ScrollTarget, onArrive?: () => void, align?: 'start' | 'center', instant?: boolean) => void>(() => {})
  const interruptRef = useRef<() => void>(() => {})
  const triggerRef = useRef<() => void>(() => {})

  useLayoutEffect(() => {
    const element = host.current, body = content.current
    if (!element || !body || !sessionId) return
    let active = true
    let pending = true
    let settleStartedAt = 0
    let settleFrame = 0
    let frame = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let stick = true
    let written = -1
    let jumping = false
    let arrived: (() => void) | undefined
    let mediaLoaded = false
    let lastBodyInteractAt = 0
    let lastScrollTop = element.scrollTop
    let lastMaxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
    let lastAnchor: ScrollAnchor | undefined
    let wasHistoryLoaded = values.current.historyLoaded
    let lastContentKey = values.current.contentKey
    let lastUser = values.current.lastUserId
    let followed = values.current.followKey

    const initialSaved = rememberPosition ? workspace.scrollPosition(sessionId) : undefined
    let target = resolveRestoreTarget(initialSaved, {
      historyLoaded: wasHistoryLoaded,
      contentKey: lastContentKey,
      now: Date.now(),
    })
    if (target.mode === 'position') {
      lastScrollTop = target.saved.top
      lastAnchor = target.saved.anchor
    } else if (rememberPosition && target.invalidate) {
      workspace.setScrollPosition(sessionId, undefined)
    }

    function atBottom() {
      return isAtConversationBottom(element!.scrollTop, element!.scrollHeight, element!.clientHeight)
    }

    function scrollTo(top: number) {
      element!.scrollTop = top
      written = element!.scrollTop
      lastScrollTop = element!.scrollTop
      lastMaxScroll = Math.max(0, element!.scrollHeight - element!.clientHeight)
    }

    function resolveSavedScrollTop(saved: { readonly top: number; readonly anchor?: ScrollAnchor }): number {
      if (saved.anchor) {
        const node = findMessageNode(body!, saved.anchor.messageId)
        if (node) {
          const desired = element!.scrollTop
            + (node.getBoundingClientRect().top - element!.getBoundingClientRect().top)
            + saved.anchor.offset
          return Math.max(0, desired)
        }
      }
      return saved.top
    }

    function syncMemory() {
      if (!rememberPosition) return
      if (stick) {
        workspace.setScrollPosition(sessionId!, undefined)
      } else {
        workspace.setScrollPosition(sessionId!, {
          top: lastScrollTop,
          ...(lastAnchor ? { anchor: lastAnchor } : {}),
          contentKey: lastContentKey,
          savedAt: Date.now(),
        })
      }
    }

    function cancelPending() {
      pending = false
      cancelAnimationFrame(settleFrame)
      settleFrame = 0
      clearTimeout(timer)
      timer = undefined
    }

    function armSettleTimer(extend: boolean) {
      if (!active || !pending) return
      const now = Date.now()
      if (!settleStartedAt) settleStartedAt = now
      if (timer !== undefined && !extend) return
      const remaining = settleStartedAt + SETTLE_MAX_MS - now
      clearTimeout(timer)
      if (remaining <= 0) {
        timer = undefined
        pending = false
        if (!stick) lastAnchor = captureMessageAnchor(element!, body!) ?? lastAnchor
        syncMemory()
        return
      }
      timer = setTimeout(() => {
        timer = undefined
        if (!active || !pending) return
        pending = false
        if (!stick) lastAnchor = captureMessageAnchor(element!, body!) ?? lastAnchor
        syncMemory()
      }, Math.min(SETTLE_QUIET_MS, remaining))
    }

    function finishPendingSoon(extend = false) {
      // 等首次绘制完成（下一帧 rAF）后再启动 300ms 静默收口窗口，避免长会话重排耗时吃光窗口导致 content-visibility 撑高漏跟底；
      // 还原期内布局变化可顺延，但受 SETTLE_MAX_MS 硬上限约束，不会在流式输出期间无限续命。
      if (settleStartedAt) {
        armSettleTimer(extend)
        return
      }
      if (!settleFrame) {
        settleFrame = requestAnimationFrame(() => {
          settleFrame = 0
          armSettleTimer(false)
        })
      }
    }

    function apply(fromResize = false) {
      if (frame) {
        cancelAnimationFrame(frame)
        frame = 0
      }
      if (!active) return
      const current = values.current
      // 切会话渲染期已把 values.current 换成新会话的值，等待本轮 cleanup，避免跨会话串写。
      if (current.sessionId !== sessionId) return
      // 所在视图隐藏（如 content-visibility: hidden 保活）时布局高度为 0，暂不消费状态，回到前台再补滚。
      if (current.paused || element!.clientHeight === 0) return

      const hadHistory = wasHistoryLoaded
      wasHistoryLoaded = wasHistoryLoaded || current.historyLoaded
      lastContentKey = current.contentKey
      const nextUser = current.lastUserId
      const userSent = hadHistory && !!nextUser && nextUser !== lastUser
      lastUser = nextUser

      if (userSent) {
        // 历史已就绪后用户发出新消息：立即结束还原、清掉旧阅读位置并贴底，不被还原窗口吞掉。
        cancelPending()
        jumping = false
        arrived = undefined
        target = { mode: 'bottom', invalidate: false }
        stick = true
        lastAnchor = undefined
        scrollTo(element!.scrollHeight)
        syncMemory()
        followed = current.followKey
        mediaLoaded = false
        return
      }

      if (pending) {
        // 历史异步到齐或 LRU 静默刷新带回新消息时，若内容指纹已变化则立即作废旧位置并归底。
        if (target.mode === 'position' && current.historyLoaded && current.contentKey !== target.saved.contentKey) {
          target = { mode: 'bottom', invalidate: true }
          lastAnchor = undefined
          if (rememberPosition) workspace.setScrollPosition(sessionId!, undefined)
        }
        scrollTo(target.mode === 'bottom' ? element!.scrollHeight : resolveSavedScrollTop(target.saved))
        stick = target.mode === 'bottom' ? true : atBottom()
        if (current.historyLoaded) finishPendingSoon(fromResize)
      } else if (stick) {
        // 贴底时跟随消息/底部留白变化与媒体加载；若非用户刚点击消息区展开/收起卡片，
        // 则 content-visibility: auto 延迟解锁、异步图表排版或窗口缩放引起的尺寸变化也保持贴底。
        const passiveResize = fromResize && Date.now() - lastBodyInteractAt >= CARD_TOGGLE_GUARD_MS
        if (current.followKey !== followed || mediaLoaded || passiveResize) {
          scrollTo(element!.scrollHeight)
        }
      }
      followed = current.followKey
      mediaLoaded = false
    }

    function schedule(fromResize = false) {
      if (!frame) frame = requestAnimationFrame(() => apply(fromResize))
    }
    function resized() { schedule(true) }
    function mutated() { schedule(false) }
    function mediaLoad() { mediaLoaded = true; schedule(true) }
    function bodyPointer() { lastBodyInteractAt = Date.now() }
    function bodyKey(event: KeyboardEvent) {
      if (event.key === 'Enter' || event.key === ' ') lastBodyInteractAt = Date.now()
    }

    function scroll() {
      if (!active || pending) return
      const top = element!.scrollTop
      const height = element!.scrollHeight
      const clientHeight = element!.clientHeight
      if (clientHeight === 0) return
      stick = nextStickAfterScroll({
        stick,
        top,
        scrollHeight: height,
        clientHeight,
        written,
        jumping,
        lastScrollTop,
        lastMaxScroll,
      })
      lastScrollTop = top
      lastMaxScroll = Math.max(0, height - clientHeight)
      lastAnchor = stick ? undefined : captureMessageAnchor(element!, body!)
      if (!jumping) syncMemory()
    }

    function interrupt(scrollUp = false) {
      cancelPending()
      jumping = false
      arrived = undefined
      if (scrollUp && element!.scrollHeight > element!.clientHeight) {
        stick = false
        lastAnchor = captureMessageAnchor(element!, body!) ?? lastAnchor
        syncMemory()
      }
    }

    function userScroll(event?: Event) {
      interrupt(event instanceof WheelEvent && event.deltaY < 0)
    }

    function keyScroll(event: KeyboardEvent) {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const key = event.key
      if (key === 'ArrowUp' || key === 'PageUp' || key === 'Home') {
        interrupt(true)
      } else if (key === 'ArrowDown' || key === 'PageDown' || key === 'End' || key === ' ') {
        interrupt(false)
      }
    }

    // 跳转算用户主动阅读：结束还原等待并停止贴底。平滑滚动的头几帧仍离底部很近，按距底重算会恢复贴底，
    // 流式输出随即把视图拉回底部，所以滚动途中不重算，停稳（scrollend）后再按落点判断；用户自己滚动也会结束跳转。
    // 只滚消息区自己：scrollIntoView 会连带滚动 overflow: hidden 的外层，整页错位。
    reveal.current = (node, onArrive, align = 'start', instant = false) => {
      cancelPending()
      stick = false
      const box = node.getBoundingClientRect()
      const above = align === 'center' ? Math.max(0, (element!.clientHeight - box.height) / 2) : 0
      const top = element!.scrollTop + box.top - element!.getBoundingClientRect().top - above
      const destination = Math.max(0, Math.min(top, element!.scrollHeight - element!.clientHeight))
      // 已经在落点就不会有 scrollend，不能进入跳转状态。
      if (Math.abs(destination - element!.scrollTop) < 1) {
        lastScrollTop = element!.scrollTop
        lastMaxScroll = Math.max(0, element!.scrollHeight - element!.clientHeight)
        stick = atBottom()
        lastAnchor = stick ? undefined : captureMessageAnchor(element!, body!)
        syncMemory()
        onArrive?.()
        return
      }
      jumping = true
      arrived = onArrive
      element!.scrollTo({ top: destination, behavior: instant || window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    }

    function settle() {
      if (!jumping) return
      const done = arrived
      jumping = false
      arrived = undefined
      lastScrollTop = element!.scrollTop
      lastMaxScroll = Math.max(0, element!.scrollHeight - element!.clientHeight)
      stick = atBottom()
      lastAnchor = stick ? undefined : captureMessageAnchor(element!, body!)
      syncMemory()
      done?.()
    }

    interruptRef.current = () => interrupt(false)
    // React 提交 DOM 后在 useLayoutEffect 里同步执行 apply：避免输入框收行/历史裁剪夹紧 scrollTop 后，
    // 延迟到下一帧的 scroll 事件与新到达的流式内容撞车，把未更新的 written 误判为用户上滚。
    triggerRef.current = () => apply(false)

    const observer = new ResizeObserver(resized)
    // 内容列的底部留白随输入区（提问卡、待办等）实测高度变化，只改 padding 时 content-box 不变，要看 border-box 才能跟着贴底。
    observer.observe(element)
    observer.observe(body, { box: 'border-box' })
    const mutation = new MutationObserver(mutated)
    mutation.observe(body, { childList: true, subtree: true, characterData: true })
    element.addEventListener('scroll', scroll, { passive: true })
    element.addEventListener('scrollend', settle)
    element.addEventListener('wheel', userScroll, { passive: true })
    element.addEventListener('touchstart', userScroll, { passive: true })
    element.addEventListener('keydown', keyScroll)
    body.addEventListener('load', mediaLoad, true)
    body.addEventListener('pointerdown', bodyPointer, true)
    body.addEventListener('click', bodyPointer, true)
    body.addEventListener('keydown', bodyKey, true)
    apply(false)

    return () => {
      active = false
      reveal.current = () => {}
      interruptRef.current = () => {}
      triggerRef.current = () => {}
      observer.disconnect()
      mutation.disconnect()
      cancelAnimationFrame(frame)
      cancelAnimationFrame(settleFrame)
      clearTimeout(timer)
      element.removeEventListener('scroll', scroll)
      element.removeEventListener('scrollend', settle)
      element.removeEventListener('wheel', userScroll)
      element.removeEventListener('touchstart', userScroll)
      element.removeEventListener('keydown', keyScroll)
      body.removeEventListener('load', mediaLoad, true)
      body.removeEventListener('pointerdown', bodyPointer, true)
      body.removeEventListener('click', bodyPointer, true)
      body.removeEventListener('keydown', bodyKey, true)
      if (!rememberPosition) return
      // 离开会话时同步收口最终状态并刷新离开时间戳（避免 DOM 换内容瞬间夹紧的 scrollTop 覆盖原值，
      // 也避免刚发消息/滚底后未等下一帧 scroll 事件就切走导致残留旧记录）。
      if (pending) {
        if (target.mode === 'position') {
          workspace.setScrollPosition(sessionId, {
            top: target.saved.top,
            ...(target.saved.anchor ? { anchor: target.saved.anchor } : {}),
            contentKey: target.saved.contentKey,
            savedAt: Date.now(),
          })
        } else {
          workspace.setScrollPosition(sessionId, undefined)
        }
      } else {
        syncMemory()
      }
    }
  }, [sessionId, workspace, host, content, rememberPosition])

  // historyLoaded、内容指纹、底部留白或暂停态变化时主动驱动同步，避免无 DOM 变更时 pending 永不收口或后台恢复后漏跟底。
  useLayoutEffect(() => {
    triggerRef.current()
  }, [historyLoaded, contentKey, followKey, lastUserId, paused])

  const jump = useCallback((target: ScrollTarget, onArrive?: () => void, align?: 'start' | 'center', instant?: boolean) => reveal.current(target, onArrive, align, instant), [])
  const interrupt = useCallback(() => interruptRef.current(), [])
  return { jump, interrupt }
}
