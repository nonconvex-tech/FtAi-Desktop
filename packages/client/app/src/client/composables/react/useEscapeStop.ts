import { useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { useStore } from 'zustand'
import { OPEN_ESCAPE_LAYER_SELECTOR } from '@ftai/design-system'
import type { ReactApplication } from '@/stores/react/application'
import { useOptionalShell } from './useShell'

const noSubscription = () => () => {}
/** 每个 composer 只处理所属的可见焦点会话；计时器和监听均随本次运行/视图撤销。 */
export function useEscapeStop(application: ReactApplication, sessionId: string, keyboard: boolean) {
  const shell = useOptionalShell()
  const settings = useSyncExternalStore(shell?.store.subscribe ?? noSubscription, () => shell?.store.getState().settingsOpen ?? false)
  const running = useStore(application.chat.store, state => !!state.sessions.get(sessionId)?.running)
  const [armed, setArmed] = useState(false)
  useLayoutEffect(() => {
    setArmed(false)
    if (!keyboard || settings || !running) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const claimed = new WeakSet<KeyboardEvent>()
    function disarm() { clearTimeout(timer); timer = undefined; setArmed(false) }
    function capture(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      // Radix 在 document 捕获阶段就能卸载 Content；先记录本次按键开始时的状态，
      // 冒泡到 window 时即使弹层已消失，也不能把同一次 Esc 当作停止键。退出动画不占键。
      if (document.querySelector(OPEN_ESCAPE_LAYER_SELECTOR)) {
        claimed.add(event)
        disarm()
      }
    }
    function key(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.repeat) return
      if (event.defaultPrevented || claimed.has(event) || !application.isSessionVisible(sessionId)) { disarm(); return }
      event.preventDefault()
      if (timer === undefined) {
        setArmed(true)
        timer = setTimeout(disarm, 1500)
      } else {
        disarm()
        application.sending.stop(sessionId)
      }
    }
    window.addEventListener('keydown', capture, true)
    window.addEventListener('keydown', key)
    window.addEventListener('blur', disarm)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('keydown', capture, true)
      window.removeEventListener('keydown', key)
      window.removeEventListener('blur', disarm)
    }
  }, [application, sessionId, keyboard, settings, running])
  return armed
}
