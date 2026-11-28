import type { FeatureTip } from '@/stores/react/feature-tips'

/** 新功能引导的清单（怎么加一条见 {@link FeatureTip}），按顺序排队，同一时刻只出一条。 */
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
