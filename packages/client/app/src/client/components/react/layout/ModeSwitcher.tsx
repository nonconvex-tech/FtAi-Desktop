import { IconDeviceLaptop } from '@tabler/icons-react'
import { useStore } from 'zustand'
import type { FeatureIcon, FeatureRailBadge } from '@ftai/plugin-sdk/features'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useSidebarList } from '@/composables/react/useSessionStates'
import { WORK_MODE } from '@/lib/shell-place'
import { cn } from '@/lib/utils'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import { ShortcutHint } from '../common/ShortcutHint'
import { SegmentedControl } from '../ui/SegmentedControl'
import { StatusDot } from '../ui/StatusDot'

interface ModeItem { id: string; label: string; description?: string | undefined; icon: FeatureIcon; activeIcon?: FeatureIcon | undefined; badge?: FeatureRailBadge | null | undefined }

/**
 * 窗口顶部的模式切换器。功能声明了模式才有得切，只有「工作」时不画（由调用方按模式数决定挂不挂）。
 * macOS 上单独定位：侧栏展开时贴着它的右缘，收起时接在导航按钮后面（样式里的 app-shell-mode-switcher）；其余平台排在菜单栏的导航按钮后面。
 */
export function ModeSwitcher({ application, shell, mac }: { application: ReactApplication; shell: ReactShell; mac: boolean }) {
  const { t, n } = useCoreMessages(), { features } = shell
  const current = useStore(shell.store, place => place.mode)
  useStore(features.registry.store, state => state.revision)
  useStore(features.store, state => state.revision)
  const attention = useSidebarList(application, shell).attentionCount
  const work: ModeItem = {
    id: WORK_MODE, label: t('sidebar.modes.work'), description: t('sidebar.modes.workDescription'), icon: IconDeviceLaptop,
    badge: attention > 0 ? { label: t('sidebar.attention.toggleCount', { count: n(attention) }) } : null,
  }
  const items = features.modeIds().map((id): ModeItem => {
    const mode = features.modeOf(id)?.feature.mode
    return mode ? { id, label: mode.label(), description: mode.description?.(), icon: mode.icon, activeIcon: mode.activeIcon, badge: mode.badge?.() } : work
  })
  const options = items.map(({ id, label, description, icon, activeIcon, badge: own }, index) => {
    const active = id === current, Icon = active ? activeIcon ?? icon : icon
    // 当前模式里有什么要处理，侧栏自己已经标着
    const badge = active ? null : own
    // 左右两端各写往那一头切的快捷键；中间的不是一次就能到，不写
    const shortcut = index === 0 ? 'previousMode' : index === items.length - 1 ? 'nextMode' : null
    return {
      value: id,
      label: badge ? `${label} (${badge.label})` : label,
      icon: <Icon />,
      mark: badge && <StatusDot tone={badge.tone ?? 'info'} />,
      tip: <span className="flex flex-col gap-0.5">
        <span className="flex items-center gap-1.5">{label}{shortcut && <ShortcutHint actionId={shortcut} />}</span>
        {description && <span className="text-muted-foreground">{description}</span>}
        {badge && <span className={cn(badge.tone === 'danger' && 'text-destructive')}>{badge.label}</span>}
      </span>,
    }
  })
  const control = <SegmentedControl iconOnly size="xs" className={mac ? 'h-7' : undefined} label={t('sidebar.modes.label')} value={current} options={options} onValueChange={shell.switchMode} />
  return <div className={cn('window-no-drag flex shrink-0', mac && 'app-shell-mode-switcher')}>{control}</div>
}
