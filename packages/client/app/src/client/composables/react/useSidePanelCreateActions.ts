import { useStore } from 'zustand'
import { IconFileText, IconGitCompare, IconMessages } from '@tabler/icons-react'
import type { FeatureIcon } from '@ftai/plugin-sdk/features'
import { featureCommandKey } from '@/lib/feature-ids'
import type { KeybindingId } from '@/lib/keybinding-utils'
import { supportsSidePanel } from '@/lib/panel-tabs'
import type { PanelTab } from '@/stores/react/panel-state'
import { useApplication } from './useApplication'
import { useCoreMessages } from './useCoreMessages'
import { useShell } from './useShell'

export interface SidePanelCreateAction {
  id: string
  icon: FeatureIcon
  label: string
  shortcut?: KeybindingId
  run(): unknown
}

/**
 * 「＋」菜单与新标签页工具卡片共用的新建入口清单，顺序：功能标签、侧边对话、审阅、文件。
 * 审阅与文件只在会话绑定本机工作区时提供；传入 `opened`（当前已开标签）时，已开着的单例不再列出，
 * 不传则全部列出（点它切过去）。
 */
export function useSidePanelCreateActions(
  scopeKey: string | null | undefined,
  opened?: readonly PanelTab[]
): SidePanelCreateAction[] {
  const app = useApplication(),
    { panels, features } = useShell(),
    { t } = useCoreMessages(),
    registrations = useStore(features.registry.store, (s) => s.registrations),
    localWorkspace = useStore(panels.store, (s) => s.localAvailable),
    // 侧边对话等工具的来源是主列会话（已安排页里是右栏的会话），不是首页的当前会话。
    currentSession = useStore(panels.store, (s) => s.mainSessionId),
    chat = !!scopeKey?.startsWith('chat:') && !panels.browserOnly(),
    sourceId = chat ? currentSession : null,
    sideChatAvailable = useStore(app.workspace.store, () => !!sourceId && app.sideChats.parentAvailable(sourceId))
  // 插件可用性可独立于注册列表变化，标签菜单和新标签页工具卡片都要跟着更新。
  useStore(features.registry.store, (s) => s.revision)
  return [
    ...registrations.flatMap((r) => {
      const spec = r.feature.sidePanelTab
      if (
        panels.browserOnly() || !spec || !supportsSidePanel(spec.surfaces) || !spec.create.available() ||
        (spec.singleton && opened?.some((tab) => tab.kind === 'feature:' + r.feature.id))
      ) return []
      return [{
        id: 'feature:' + r.feature.id,
        icon: spec.icon,
        label: spec.create.label(),
        shortcut: spec.shortcutCommand ? featureCommandKey(r.feature.id, spec.shortcutCommand) : undefined,
        run: () => panels.openFeature(r.feature.id)
      }]
    }),
    ...(sourceId && sideChatAvailable
      ? [{ id: 'sideChat', icon: IconMessages, label: t('sidePanel.actions.sideChat'), shortcut: 'openSideChat' as const, run: () => app.sideChats.open(sourceId) }]
      : []),
    ...(chat && app.workbench && localWorkspace
      ? [
          ...(opened?.some((tab) => tab.kind === 'review')
            ? []
            : [{ id: 'review', icon: IconGitCompare, label: t('sidePanel.actions.review'), shortcut: 'openReview' as const, run: () => panels.openReview() }]),
          { id: 'file', icon: IconFileText, label: t('sidePanel.actions.file'), shortcut: 'openFileTab' as const, run: () => panels.openFile() }
        ]
      : [])
  ]
}
