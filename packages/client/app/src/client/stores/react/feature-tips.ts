import { createStore } from 'zustand/vanilla'
import { FIRST_VERSION_PREFERENCE_KEY } from '@shared/first-version'
import { compareVersions } from '@/services/plugin-marketplace.service'
import type { PersistenceService } from '@/types/persistence'

/** 一条新功能引导里排队要用的部分；锚点、文案与操作归界面，见 components/react/feature-tips。 */
export interface FeatureTipEntry {
  id: string
  /** 带来这个功能的版本。 */
  since: string
}

/** 本机已经看过的引导 id。 */
const SEEN_KEY = 'feature-tips:seen'

/** 产品约束见 docs/features/feature-tips.md：进入主界面后等 3 秒、两条之间隔 5 秒、每次启动最多 2 条。 */
export const FEATURE_TIP_TIMING = { startDelay: 3_000, gap: 5_000, perLaunch: 2 }

/**
 * 升级后该出的引导，按清单顺序：开始使用的版本早于引导的版本（全新安装与没记下开始版本的都不出），
 * 引导的版本不晚于当前版本，且本机没看过。
 */
export function pendingFeatureTips<T extends FeatureTipEntry>(tips: readonly T[], firstVersion: unknown, currentVersion: string, seen: ReadonlySet<string>): T[] {
  if (typeof firstVersion !== 'string' || !firstVersion) return []
  return tips.filter(tip => !seen.has(tip.id) && compareVersions(firstVersion, tip.since) < 0 && compareVersions(tip.since, currentVersion) <= 0)
}

export interface FeatureTipsPort {
  persistence: Pick<PersistenceService, 'get' | 'set'>
  version: string
  /** 此刻能不能出引导：已进入主界面、窗口在前台、没有开着的对话框。 */
  idle(): boolean
  /** 上面任一条件变化时通知。 */
  subscribeIdle(listener: () => void): () => void
  warn(message: string, error: unknown): void
}

/**
 * 新功能引导的排队：同一时刻最多一条（`current`），只在空闲时出；不空闲了先收起，不算看过，空闲了再出。
 * 用户关掉一条才记为看过并落盘，隔一段时间再出下一条；每次启动最多出几条，剩下的下次启动再出。
 */
export function createFeatureTips(tips: readonly FeatureTipEntry[], port: FeatureTipsPort, timing = FEATURE_TIP_TIMING) {
  const store = createStore(() => ({ current: null as string | null }))
  let queue: string[] = [], seen: string[] = [], dismissed = 0
  let loaded = false, disposed = false, readyAt = 0, notBefore = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const unsubscribe = port.subscribeIdle(evaluate)

  function show(current: string | null) { if (store.getState().current !== current) store.setState({ current }) }
  function evaluate() {
    clearTimeout(timer); timer = undefined
    if (disposed || !loaded) return
    const next = dismissed < timing.perLaunch ? queue[0] : undefined
    if (!next || !port.idle()) return show(null)
    // 启动延时从第一次进入空闲算起：登录、导入等停在别的页面上的时间不算，进主界面后先让用户看清界面。
    if (!readyAt) { readyAt = Date.now(); notBefore = Math.max(notBefore, readyAt + timing.startDelay) }
    const wait = notBefore - Date.now()
    if (wait > 0) { show(null); timer = setTimeout(evaluate, wait); return }
    show(next)
  }

  return {
    store,
    async start() {
      try {
        const [firstVersion, saved] = await Promise.all([port.persistence.get<unknown>(FIRST_VERSION_PREFERENCE_KEY, null), port.persistence.get<unknown>(SEEN_KEY, [])])
        if (disposed) return
        seen = Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []
        queue = pendingFeatureTips(tips, firstVersion, port.version, new Set(seen)).map(tip => tip.id)
      } catch (error) {
        // 读不到就这次不出，下次启动再试；宁可漏出也不重复出。
        if (!disposed) port.warn('failed to load feature tips', error)
        return
      }
      loaded = true
      evaluate()
    },
    /** 用户关掉当前这条（知道了、去看看或 Esc）；只认当前这条，迟到的重复调用不影响下一条。 */
    dismiss(id: string) {
      if (disposed || store.getState().current !== id) return
      queue = queue.filter(item => item !== id)
      seen = [...seen.filter(item => item !== id), id]
      dismissed += 1
      notBefore = Date.now() + timing.gap
      void port.persistence.set(SEEN_KEY, seen).catch(error => { if (!disposed) port.warn('failed to save seen feature tips', error) })
      evaluate()
    },
    dispose() {
      if (disposed) return
      disposed = true
      clearTimeout(timer)
      unsubscribe()
      show(null)
    },
  }
}
export type FeatureTips = ReturnType<typeof createFeatureTips>
