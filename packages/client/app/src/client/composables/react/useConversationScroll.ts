import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import type { ReactWorkspace } from '@/stores/react/workspace'

/**
 * 还原期间不把 DOM 临时夹到顶部的位置写回；贴底跟随与用户主动阅读是两种状态。不提供「回到底部」按钮。
 * 贴底时只在 followKey 变化（消息本身或底部留白变了）时滚到底；用户展开、收起卡片引起的尺寸变化不拉动视图。
 * 返回的函数把某个元素滚到视口顶部（消息导航条的跳转），同样归这里的状态管；停稳后回调 onArrive，途中被用户滚动打断则不回调。
 */
export function useConversationScroll(host: RefObject<HTMLDivElement>, content: RefObject<HTMLDivElement>, workspace: ReactWorkspace, sessionId: string | null, historyLoaded: boolean, followKey: string, lastUserId?: string, rememberPosition = true) {
  const values = useRef({ historyLoaded, followKey, lastUserId })
  values.current = { historyLoaded, followKey, lastUserId }
  const reveal = useRef<(target: HTMLElement, onArrive?: () => void) => void>(() => {})
  useLayoutEffect(() => {
    const element = host.current, body = content.current
    if (!element || !body || !sessionId) return
    let active = true, pending = true, frame = 0, timer: ReturnType<typeof setTimeout> | undefined, stick = true, written = -1, jumping = false, arrived: (() => void) | undefined
    let lastScrollTop = element.scrollTop, lastScrollHeight = element.scrollHeight
    const target = (rememberPosition ? workspace.scrollTop(sessionId) : undefined) ?? 'bottom'
    let lastUser = values.current.lastUserId, followed = values.current.followKey
    function atBottom() { return element!.scrollHeight - element!.scrollTop - element!.clientHeight < 60 }
    function scrollTo(top: number) {
      element!.scrollTop = top
      written = element!.scrollTop
      lastScrollTop = element!.scrollTop
      lastScrollHeight = element!.scrollHeight
    }
    function apply() {
      frame = 0
      if (!active) return
      if (pending) {
        scrollTo(target === 'bottom' ? element!.scrollHeight : target)
        stick = atBottom()
        // 历史到齐后再等 300ms，期间图片等撑高就重新还原；之后结束还原。记忆位置超出
        // 现在的内容（上次展开过的卡片这次收起）时停在能到的最远处，不能一直等：等待期间不跟随、发送也不贴底。
        if (values.current.historyLoaded) { clearTimeout(timer); timer = setTimeout(() => { pending = false }, 300) }
      } else if (stick && values.current.followKey !== followed) scrollTo(element!.scrollHeight)
      followed = values.current.followKey
      const next = values.current.lastUserId
      if (!pending && next && next !== lastUser) { stick = true; scrollTo(element!.scrollHeight) }
      lastUser = next
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(apply) }
    function scroll() {
      if (!active || pending) return
      const top = element!.scrollTop, height = element!.scrollHeight
      // 自己写入位置引起的 scroll 事件晚一帧才到，这期间提问卡等撑大底部留白，按距底重算会误判为离开底部、停止跟随；
      // 位置仍是自己写的就保持原状态，只有用户滚动或内容变短被浏览器夹回时才重算。
      if (top !== written && !jumping) {
        // 指针落在内联跨源 iframe 上方向上滚动时，DOM wheel 不会冒泡到外层容器；
        // 内容总高未缩减而 scrollTop 主动减小说明用户主动上滚，立即解除流式贴底。
        if (top < lastScrollTop && height >= lastScrollHeight) stick = false
        else stick = atBottom()
      }
      lastScrollTop = top
      lastScrollHeight = height
      if (rememberPosition) workspace.setScrollTop(sessionId!, top)
    }
    function userScroll(event?: Event) { pending = false; jumping = false; arrived = undefined; clearTimeout(timer); if (event instanceof WheelEvent && event.deltaY < 0) stick = false }
    // 跳转算用户主动阅读：结束还原等待并停止贴底。平滑滚动的头几帧仍离底部很近，按距底重算会恢复贴底，
    // 流式输出随即把视图拉回底部，所以滚动途中不重算，停稳（scrollend）后再按落点判断；用户自己滚动也会结束跳转。
    // 只滚消息区自己：scrollIntoView 会连带滚动 overflow: hidden 的外层，整页错位。
    reveal.current = (target, onArrive) => {
      pending = false; clearTimeout(timer); stick = false
      const top = element!.scrollTop + target.getBoundingClientRect().top - element!.getBoundingClientRect().top
      const destination = Math.max(0, Math.min(top, element!.scrollHeight - element!.clientHeight))
      // 已经在落点就不会有 scrollend，不能进入跳转状态。
      if (Math.abs(destination - element!.scrollTop) < 1) { onArrive?.(); return }
      jumping = true; arrived = onArrive
      element!.scrollTo({ top: destination, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    }
    function settle() {
      if (!jumping) return
      const done = arrived
      jumping = false; arrived = undefined; stick = atBottom()
      done?.()
    }
    const observer = new ResizeObserver(schedule)
    // 内容列的底部留白随输入区（提问卡、待办等）实测高度变化，只改 padding 时 content-box 不变，要看 border-box 才能跟着贴底。
    observer.observe(element); observer.observe(body, { box: 'border-box' })
    const mutation = new MutationObserver(schedule); mutation.observe(body, { childList: true, subtree: true, characterData: true })
    element.addEventListener('scroll', scroll, { passive: true }); element.addEventListener('scrollend', settle); element.addEventListener('wheel', userScroll, { passive: true }); element.addEventListener('touchstart', userScroll, { passive: true }); body.addEventListener('load', schedule, true)
    apply()
    return () => {
      active = false; reveal.current = () => {}; observer.disconnect(); mutation.disconnect(); cancelAnimationFrame(frame); clearTimeout(timer)
      element.removeEventListener('scroll', scroll); element.removeEventListener('scrollend', settle); element.removeEventListener('wheel', userScroll); element.removeEventListener('touchstart', userScroll); body.removeEventListener('load', schedule, true)
    }
  }, [sessionId, workspace, host, content, rememberPosition])
  return useCallback((target: HTMLElement, onArrive?: () => void) => reveal.current(target, onArrive), [])
}
