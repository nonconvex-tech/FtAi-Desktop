import { memo, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { IconLayoutSidebarRight, IconArrowsDiagonal, IconArrowsDiagonalMinimize2 } from '@tabler/icons-react'
import type { KeybindingId } from '@/lib/keybinding-utils'
import { useShell } from '@/composables/react/useShell'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { Button } from '../ui/Button'
import { Tooltip, TooltipTrigger, TooltipContent } from '../ui/Tooltip'
import { ShortcutHint } from '../common/ShortcutHint'

function PanelAction({
  label,
  onClick,
  children,
  pressed,
  actionId
}: {
  label: string
  onClick(): void
  children: ReactNode
  pressed: boolean
  actionId: KeybindingId
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          className="page-toolbar-button"
          aria-label={label}
          aria-pressed={pressed}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="flex items-center gap-1.5">
        {label}
        <ShortcutHint actionId={actionId} />
      </TooltipContent>
    </Tooltip>
  )
}
export const PanelControls = memo(function PanelControls() {
  const { panels } = useShell(),
    { t } = useCoreMessages(),
    // 只订阅控件显隐与按钮态字段，脱离 panels.setSize 等高频尺寸帧更新。
    state = useStore(
      panels.store,
      useShallow((s) => {
        const scope = s.scopeKey ? s.scopes.get(s.scopeKey) : undefined
        return { available: s.available, fullView: s.fullView, open: scope?.open ?? false }
      })
    )
  if (!state.available) return null
  const sideLabel = t(state.open ? 'workspaceLayout.hideTabs' : 'workspaceLayout.showTabs')
  return (
    <>
      <PanelAction
        label={t(state.fullView ? 'workspaceLayout.exitFullView' : 'workspaceLayout.enterFullView')}
        onClick={panels.toggleFullView}
        actionId="toggleFullView"
        pressed={state.fullView}
      >
        {state.fullView ? <IconArrowsDiagonalMinimize2 /> : <IconArrowsDiagonal />}
      </PanelAction>
      <PanelAction
        label={sideLabel}
        onClick={panels.toggleSide}
        actionId="toggleChangeSidebar"
        pressed={state.open}
      >
        <IconLayoutSidebarRight />
      </PanelAction>
    </>
  )
})
