import type { Announcement } from '../announcement.ts'
import type { AnnouncementReceiptAction } from '../host-types.ts'
import type { TrackingValue } from '@ftai/plugin-sdk-internal/app'

export interface AnnouncementPort {
  active(signal: AbortSignal): Promise<Announcement[]>
  receipt(id: string, action: AnnouncementReceiptAction): Promise<void>
}
/**
 * 一代插件一份运行时；组件只订阅，轮询与窗口监听由启动钩子持有。
 * 展示与关闭经回执记在公告服务里，埋点（`track`）只补回执没有的点击按钮。
 */
export function createAnnouncements(port: AnnouncementPort, warn: (message: string, error: unknown) => void, track: (name: string, properties?: Record<string, TrackingValue>) => void = () => {}) {
  let state = { subject: null as string | null, items: [] as Announcement[] }
  const listeners = new Set<() => void>(), dismissed = new Set<string>(), impressed = new Set<string>()
  let started = false, disposed = false, delayed = true, lastFetchedAt = 0
  let initial: ReturnType<typeof setTimeout> | undefined, poll: ReturnType<typeof setInterval> | undefined
  let request: AbortController | undefined
  const publish = () => { state = { ...state }; for (const listener of listeners) listener() }
  async function refresh() {
    if (!started || disposed || !state.subject) return
    request?.abort()
    const controller = new AbortController(); request = controller
    try {
      const items = await port.active(controller.signal)
      if (controller.signal.aborted || !started || disposed) return
      state.items = items; lastFetchedAt = Date.now(); publish()
    } catch (error) { if (!controller.signal.aborted && !disposed) warn('failed to load announcements', error) }
    finally { if (request === controller) request = undefined }
  }
  const focus = () => { if (!delayed && Date.now() - lastFetchedAt >= 15 * 60 * 1000) void refresh() }
  function stop() {
    started = false; request?.abort(); request = undefined
    clearTimeout(initial); clearInterval(poll); initial = undefined; poll = undefined
    window.removeEventListener('focus', focus)
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot: () => state,
    setSubject(subject: string | null) {
      if (disposed || subject === state.subject) return
      // 先清空并作废旧请求；同一账号切公司也不能继续显示上个主体的公告。
      request?.abort(); request = undefined
      dismissed.clear(); impressed.clear(); lastFetchedAt = 0
      state = { subject, items: [] }; publish()
      if (!delayed) void refresh()
    },
    visible(type: 'banner' | 'modal') { return state.items.find(item => item.displayType === type && !dismissed.has(item.id)) ?? null },
    impression(id: string) {
      if (disposed || !state.subject || impressed.has(id)) return
      impressed.add(id)
      void port.receipt(id, 'impression').catch(error => { if (!disposed) warn('failed to report an impression', error) })
    },
    dismiss(id: string) {
      if (disposed || !state.subject || dismissed.has(id)) return
      dismissed.add(id); publish()
      void port.receipt(id, 'dismiss').catch(error => { if (!disposed) warn('failed to report a dismissal', error) })
    },
    /** 点了公告的按钮（打开外链之前）。 */
    ctaClicked(item: Announcement) {
      if (!disposed && state.subject) track('cta.click', { announcement_id: item.id, display_type: item.displayType })
    },
    refresh,
    connected() { if (!delayed) void refresh() },
    disconnected() { request?.abort(); request = undefined },
    start() {
      if (disposed || started) return () => {}
      started = true; delayed = true
      initial = setTimeout(() => { initial = undefined; delayed = false; void refresh(); poll = setInterval(() => void refresh(), 6 * 60 * 60 * 1000) }, 10_000)
      window.addEventListener('focus', focus)
      return stop
    },
    dispose() { if (disposed) return; stop(); disposed = true; state = { subject: null, items: [] }; listeners.clear(); dismissed.clear(); impressed.clear() },
  }
}
export type Announcements = ReturnType<typeof createAnnouncements>
