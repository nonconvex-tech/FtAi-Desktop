import { createStore } from 'zustand/vanilla'
import type { ActivityService } from '@/services/account-host'

/** 当日按北京时间（UTC+8）切分，与统计口径一致。 */
const DAY_MS = 86_400_000
const BEIJING_OFFSET_MS = 8 * 3_600_000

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
  /** 当日去重表：key → 下次允许上报的时间。 */
  let attempts = new Map<string, number>()
  /** 授权选择每变一次就递增，在途轮次只认发起时的那一代。 */
  let epoch = 0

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
    epoch++
    attempts = new Map()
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
    const day = Math.floor((now + BEIJING_OFFSET_MS) / DAY_MS)
    const key = `${day}:${signedIn()}:${event}`
    const table = attempts
    if ((table.get(key) ?? 0) > now) return
    // 一次只发一个请求；成功保持当日去重，失败等下一次符合条件的操作，不自动补报。
    table.set(key, Infinity)
    try {
      if (await service.recordActivity(event)) return
    } catch { /* 统计失败不影响主流程 */ }
    table.set(key, Date.now() + 60_000)
  }

  return {
    store, load, setEnabled,
    interact() {
      if (enabled() && service?.foregroundInteraction()) void record('app_active')
    },
    /** 提交时确认是前台操作；成功时即使用户已切换窗口，也只认同一次授权下发起的轮次。 */
    beginUserTurn() {
      if (!enabled() || !service?.foregroundInteraction()) return undefined
      const turnEpoch = epoch
      return () => { if (turnEpoch === epoch) void record('chat_success') }
    },
    dispose() { disposed = true; attempts.clear() },
  }
}
