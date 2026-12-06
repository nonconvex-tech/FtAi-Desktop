import { memo, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import {
  IconLayoutSidebarRight,
  IconLayoutSidebar,
  IconLayoutBottombar,
  IconArrowsDiagonal,
  IconArrowsDiagonalMinimize2,
  IconArrowsLeftRight,
  IconX
} from '@tabler/icons-react'
import type { KeybindingId } from '@/lib/keybinding-utils'
import { useShell } from '@/composables/react/useShell'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Button } from '../ui/Button'
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/Tooltip'
import { ShortcutHint } from '../common/ShortcutHint'

export function PanelAction({
  label,
  onClick,
  children,
  pressed,
  actionId,
  disabled = false,
  side = 'bottom'
}: {
  label: string
  onClick(): void
  children: ReactNode
  pressed?: boolean
  actionId?: KeybindingId
  disabled?: boolean
  /** 顶栏按钮的提示朝下；底部面板里的收起键朝上。 */
  side?: 'top' | 'bottom'
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          className="page-toolbar-button"
          disabled={disabled}
          aria-label={label}
          aria-pressed={pressed}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side={side} className="flex items-center gap-1.5">
        {label}
        <ShortcutHint actionId={actionId} />
      </TooltipContent>
    </Tooltip>
  )
}
export const PanelControls = memo(function PanelControls({ bottom = false }: { bottom?: boolean }) {
  const { panels, features } = useShell(),
    { t } = useCoreMessages(),
    // 只订阅控件显隐与按钮态字段，脱离 panels.setSize 等高频尺寸帧更新。
    state = useStore(
      panels.store,
      useShallow((s) => {
        const scope = s.scopeKey ? s.scopes.get(s.scopeKey) : undefined
        return {
          available: s.available,
          bottomAvailable: s.bottomAvailable,
          fullView: s.fullView,
          contentSide: s.contentSide,
          scopeKey: s.scopeKey,
          open: scope?.open ?? false,
          bottomOpen: scope?.bottomOpen ?? false,
          hasBottomTabs: (scope?.bottom.length ?? 0) > 0,
        }
      })
    )
  const registrations = useStore(features.registry.store, (s) => s.registrations)
  useStore(features.registry.store, (s) => s.revision)
  if (bottom)
    return (
      <PanelAction label={t('bottomDock.collapse')} onClick={panels.toggleBottom} side="top">
        <IconX />
      </PanelAction>
    )
  if (!state.available) return null
  // 只有首选落点就是底部的功能才能带出默认底部标签。
  const canBottom =
    state.bottomAvailable &&
    (state.hasBottomTabs ||
      registrations.some(
        (r) =>
          r.feature.sidePanelTab?.surfaces[0] === 'bottom' &&
          r.feature.sidePanelTab.create.available()
      ))
  const sideLabel = t(state.open ? 'workspaceLayout.hideTabs' : 'workspaceLayout.showTabs')
  return (
    <>
      {state.open && !state.fullView && (
        <PanelAction label={t('workspaceLayout.swapPanes')} onClick={panels.swap}>
          <IconArrowsLeftRight />
        </PanelAction>
      )}
      <PanelAction
        label={t(state.fullView ? 'workspaceLayout.exitFullView' : 'workspaceLayout.enterFullView')}
        onClick={panels.toggleFullView}
        actionId="toggleFullView"
        pressed={state.fullView}
      >
        {state.fullView ? <IconArrowsDiagonalMinimize2 /> : <IconArrowsDiagonal />}
      </PanelAction>
      {canBottom && (
        <PanelAction
          label={t(state.bottomOpen ? 'bottomDock.collapse' : 'bottomDock.expand')}
          onClick={panels.toggleBottom}
          actionId="toggleBottomDock"
          pressed={state.bottomOpen}
        >
          <IconLayoutBottombar />
        </PanelAction>
      )}
      <PanelAction
        label={sideLabel}
        onClick={panels.toggleSide}
        actionId="toggleChangeSidebar"
        pressed={state.open}
      >
        {state.contentSide === 'left' ? <IconLayoutSidebar /> : <IconLayoutSidebarRight />}
      </PanelAction>
    </>
  )
})
