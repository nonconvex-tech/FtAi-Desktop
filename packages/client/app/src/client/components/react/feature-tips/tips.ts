import type { FeatureTipEntry } from '@/stores/react/feature-tips'
import type { ReactShell } from '@/stores/react/shell'

/**
 * 一条新功能引导。新增：在清单里加一项、在核心文案的 `featureTips` 下补中英两份，`since` 填带来这个功能的版本；
 * 发过两三个版本后从清单删掉，看过的记录留在用户偏好里无害。规则见 docs/features/feature-tips.md。
 */
export interface FeatureTip extends FeatureTipEntry {
  /** 指着的元素，即带 `data-feature-tip="<anchor>"` 的元素；导航栏按钮是 `rail:<入口>`。不在屏幕上时引导等着，不算看过。 */
  anchor: string
  /** 卡片在锚点的哪一侧，缺省右侧。 */
  side?: 'top' | 'right' | 'bottom' | 'left'
  /** 核心文案键：标题、说明与主操作按钮。 */
  title: string
  description: string
  action: { label: string; run(shell: ReactShell): void }
}

/** 按顺序排队，同一时刻只出一条。 */
export const FEATURE_TIPS: readonly FeatureTip[] = [
  {
    id: 'plugin-market',
    since: '0.14.10',
    anchor: 'rail:plugins',
    title: 'featureTips.pluginMarket.title',
    description: 'featureTips.pluginMarket.description',
    action: { label: 'featureTips.pluginMarket.action', run: shell => shell.openCapabilities({ tab: 'plugins' }) },
  },
]
