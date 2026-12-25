import { memo, useState } from 'react'
import { useStore } from 'zustand'
import { IconPlus, IconWorldMap } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useShell } from '@/composables/react/useShell'
import { useSidePanelCreateActions } from '@/composables/react/useSidePanelCreateActions'
import { currentTabs } from '@/stores/react/panel-state'
import { Button } from '../ui/Button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger
} from '../ui/DropdownMenu'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { ShortcutHint } from '../common/ShortcutHint'
import { isMenuKey } from './TabFrame'

/** 「＋」：左键新建标签页，右键或菜单键打开工具菜单。Trigger 禁用自带的左键展开，只作菜单锚点。 */
export const AddTab = memo(function AddTab() {
  const { panels } = useShell(),
    { t } = useCoreMessages(),
    [menu, setMenu] = useState(false)
  return (
    <DropdownMenu open={menu} onOpenChange={setMenu}>
      <DropdownMenuTrigger asChild disabled>
        {/* 新建按钮右侧留白，加上工具条 6px 间距共 34px，不和右侧窗格控制连成一组（对齐 Codex）。 */}
        <div
          data-side-panel-tab-add
          className="shrink-0 pe-7"
          onContextMenu={(e) => {
            e.preventDefault()
            setMenu(true)
          }}
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="window-no-drag shrink-0"
                aria-label={t('sidePanel.tabs.addTab')}
                aria-haspopup="menu"
                onClick={() => openBrowserTab(panels)}
                onKeyDown={(e) => {
                  if (!isMenuKey(e)) return
                  e.preventDefault()
                  setMenu(true)
                }}
              >
                <IconPlus />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="flex items-center gap-2">
              {t('sidePanel.tabs.addTab')}
              <ShortcutHint keys="mod+t" />
            </TooltipContent>
          </Tooltip>
        </div>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={4}
        className="w-48 p-1"
        aria-label={t('sidePanel.newTab.tools')}
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <AddTabItems />
      </DropdownMenuContent>
    </DropdownMenu>
  )
})
/** 新标签页开在当前标签右边。 */
const openBrowserTab = (panels: ReturnType<typeof useShell>['panels']) =>
  panels.openBrowser(panels.current().sideActive ?? undefined)

/** 独立成组件：菜单打开时才挂载，才跟随插件可用性与已开的标签。 */
function AddTabItems() {
  const { panels } = useShell(),
    { t } = useCoreMessages(),
    scopeKey = useStore(panels.store, (s) => s.scopeKey),
    actions = useSidePanelCreateActions(scopeKey, useStore(panels.store, currentTabs))
  return (
    <>
      <DropdownMenuItem onSelect={() => openBrowserTab(panels)}>
        <IconWorldMap />
        <span className="flex-1">{t('sidePanel.actions.browser')}</span>
        <ShortcutHint keys="mod+t" />
      </DropdownMenuItem>
      {actions.map(({ id, icon: Icon, label, shortcut, run }) => (
        <DropdownMenuItem key={id} onSelect={() => void run()}>
          <Icon />
          <span className="flex-1">{label}</span>
          <ShortcutHint actionId={shortcut} />
        </DropdownMenuItem>
      ))}
    </>
  )
}
