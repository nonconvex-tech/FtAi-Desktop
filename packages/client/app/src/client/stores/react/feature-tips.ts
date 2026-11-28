import { FIRST_VERSION_PREFERENCE_KEY } from '@shared/first-version'
import { compareVersions } from '@/services/plugin-marketplace.service'
import type { PersistenceService } from '@/types/persistence'
import type { ShellTipSource } from './shell-tips'
import type { ReactShell } from './shell'

/**
 * 一条新功能引导。清单在 components/react/feature-tips/tips.ts；新增时在清单里加一项、在核心文案的 `featureTips` 下补中英两份，
 * `since` 填带来这个功能的版本；发过两三个版本后从清单删掉，看过的记录留在用户偏好里无害。
 */
export interface FeatureTip {
  id: string
  /** 带来这个功能的版本。 */
  since: string
  /** 指着的元素，即带 `data-feature-tip="<anchor>"` 的元素；导航栏按钮是 `rail:<入口>`。不在屏幕上时引导等着，不算看过。 */
  anchor: string
  /** 卡片在锚点的哪一侧，缺省右侧。 */
  side?: 'top' | 'right' | 'bottom' | 'left'
  /** 核心文案键：标题、说明与主操作按钮。 */
  title: string
  description: string
  action: { label: string; run(shell: ReactShell): void }
}

/** 本机已经看过的引导 id。 */
const SEEN_KEY = 'feature-tips:seen'

/** 产品约束：每次启动最多出 2 条新功能引导，剩下的下次启动再出。 */
export const FEATURE_TIPS_PER_LAUNCH = 2

/**
 * 升级后该出的引导，按清单顺序：开始使用的版本早于引导的版本（全新安装与没记下开始版本的都不出），
 * 引导的版本不晚于当前版本，且本机没看过。
 */
export function pendingFeatureTips<T extends Pick<FeatureTip, 'id' | 'since'>>(tips: readonly T[], firstVersion: unknown, currentVersion: string, seen: ReadonlySet<string>): T[] {
  if (typeof firstVersion !== 'string' || !firstVersion) return []
  return tips.filter(tip => !seen.has(tip.id) && compareVersions(firstVersion, tip.since) < 0 && compareVersions(tip.since, currentVersion) <= 0)
}

export interface FeatureTipsPort {
  persistence: Pick<PersistenceService, 'get' | 'set'>
  version: string
  /** 用户点了引导的主按钮：做这条引导的操作。 */
  run(tip: FeatureTip): void
  warn(message: string, error: unknown): void
}

/**
 * 新功能引导这一类提示（何时出、与别的提示怎么让见 shell-tips.ts）：升级后该出的按清单顺序排队，用户关掉一条
 * （知道了、去看看或 Esc）才记为看过并落盘；每次启动最多出几条，剩下的下次启动再出。
 */
export function createFeatureTips(tips: readonly FeatureTip[], port: FeatureTipsPort, perLaunch = FEATURE_TIPS_PER_LAUNCH) {
  const listeners = new Set<() => void>()
  let queue: FeatureTip[] = [], seen: string[] = [], closed = 0, disposed = false
  const notify = () => { for (const listener of [...listeners]) listener() }

  function close(tip: FeatureTip) {
    if (disposed || !queue.includes(tip)) return
    queue = queue.filter(item => item !== tip)
    seen = [...seen.filter(id => id !== tip.id), tip.id]
    closed += 1
    void port.persistence.set(SEEN_KEY, seen).catch(error => { if (!disposed) port.warn('failed to save seen feature tips', error) })
    notify()
  }
  const source: ShellTipSource = {
    peek() {
      const tip = closed < perLaunch ? queue[0] : undefined
      if (!tip) return null
      return {
        tip: { key: `feature:${tip.id}`, anchor: tip.anchor, side: tip.side, title: tip.title, description: tip.description, dismissLabel: 'featureTips.dismiss', actionLabel: tip.action.label },
        dismiss: () => close(tip),
        escape: () => close(tip),
        act: () => { close(tip); port.run(tip) },
      }
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }

  return {
    source,
    async start() {
      try {
        const [firstVersion, saved] = await Promise.all([port.persistence.get<unknown>(FIRST_VERSION_PREFERENCE_KEY, null), port.persistence.get<unknown>(SEEN_KEY, [])])
        if (disposed) return
        seen = Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []
        queue = pendingFeatureTips(tips, firstVersion, port.version, new Set(seen))
      } catch (error) {
        // 读不到就这次不出，下次启动再试；宁可漏出也不重复出。
        if (!disposed) port.warn('failed to load feature tips', error)
        return
      }
      notify()
    },
    dispose() { disposed = true; listeners.clear() },
  }
}
