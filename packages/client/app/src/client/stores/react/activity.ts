import { createStore } from 'zustand/vanilla'
import type { ActivityService } from '@/services/account-host'

type ActivityEvent = 'app_active' | 'chat_success'
interface ActivityState {
  enabled: boolean
  /** 仅宿主确认从未选择时询问；不把加载中、读取失败或已拒绝当成首次启动。 */
  needsConsent: boolean
  status: 'loading' | 'ready' | 'saving' | 'loadFailed' | 'saveFailed'
}

/** 只在用户操作时检查，不开定时器。持久化、登录态和最终去重均由宿主负责。 */
export function createActivity(service: ActivityService | undefined, signedIn: () => boolean) {
  const store = createStore<ActivityState>(() => ({ enabled: false, needsConsent: false, status: 'loading' }))
  let disposed = false
  let nextAttempt = new Map<string, number>()

  async function load() {
    if (!service || disposed || store.getState().status === 'saving') return
    store.setState({ status: 'loading' })
    try {
      const enabled = await service.activityEnabled()
      if (!disposed) store.setState({ enabled: enabled === true, needsConsent: enabled === null, status: 'ready' })
    } catch {
      if (!disposed) store.setState({ enabled: false, needsConsent: false, status: 'loadFailed' })
    }
  }

  async function setEnabled(enabled: boolean, firstChoice = false) {
    const { status, needsConsent } = store.getState()
    if (!service || disposed || (firstChoice && !needsConsent) || (status !== 'ready' && status !== 'saveFailed')) return
    // 先停发并废弃旧选择下的在途轮次。写入失败也不恢复统计，用户可以直接重试。
    nextAttempt = new Map()
    store.setState({ status: 'saving' })
    try {
      const saved = await service.setActivityEnabled(enabled, firstChoice)
      // 另一窗口可能已选择不参与，以宿主实际落盘的选择为准。
      if (!disposed) store.setState({ enabled: saved === true, needsConsent: false, status: 'ready' })
    } catch {
      // 未能持久化时本次不采集，也不能用弹窗挡住用户；下次启动再以本机记录为准。
      if (!disposed) store.setState({ needsConsent: false, status: 'saveFailed' })
    }
  }

  function enabled() {
    const state = store.getState()
    return !disposed && state.enabled && state.status === 'ready'
  }

  async function record(event: ActivityEvent) {
    if (!service || !enabled()) return
    const now = Date.now()
    const day = Math.floor((now + 8 * 3_600_000) / 86_400_000)
    const key = `${day}:${signedIn()}:${event}`
    const attempts = nextAttempt
    if ((attempts.get(key) ?? 0) > now) return
    // 一次只发一个请求；成功保持当日去重，失败等下一次符合条件的操作，不自动补报。
    attempts.set(key, Infinity)
    try {
      if (await service.recordActivity(event)) return
    } catch { /* 统计失败不影响主流程 */ }
    attempts.set(key, Date.now() + 60_000)
  }

  return {
    store, load, setEnabled,
    interact() {
      if (enabled() && service?.foregroundInteraction()) void record('app_active')
    },
    /** 提交时确认是前台操作；成功时即使用户已切换窗口，也只认同一次授权下发起的轮次。 */
    beginUserTurn() {
      if (!enabled() || !service?.foregroundInteraction()) return undefined
      const consent = nextAttempt
      return () => { if (consent === nextAttempt) void record('chat_success') }
    },
    dispose() { disposed = true; nextAttempt.clear() },
  }
}
