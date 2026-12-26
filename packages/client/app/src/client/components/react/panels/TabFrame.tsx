import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { IconX } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useShell } from '@/composables/react/useShell'
import { cn } from '@/lib/utils'
import { currentTabs, type PanelTab } from '@/stores/react/panel-state'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  MENU_ACTION_DELAY_MS
} from '../ui/DropdownMenu'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { ShortcutHint } from '../common/ShortcutHint'

const TAB_DRAG_TYPE = 'application/x-ftai-side-panel-tab'
// 超长标题在右缘 12px 内渐隐，不显示省略号；短标题够不到渐变区，不受影响。
export const TAB_TITLE_CLASS =
  'min-w-0 flex-1 overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,black_calc(100%-12px),transparent)]'

/** Windows/Linux 的菜单键与跨平台惯例 Shift+F10 都打开标签菜单；裸 F10 是菜单栏焦点键，不吞。 */
export const isMenuKey = (event: KeyboardEvent) =>
  event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)

export interface TabProps<T extends PanelTab = PanelTab> {
  tab: T
  /** 正显示着它的内容。 */
  active: boolean
  /** 拖着标签悬停在它上面时，插入线画在哪一侧。 */
  drop?: 'left' | 'right'
  /** 点了关闭按钮。 */
  onClose(id: string): void
}
/** 包一层菜单动作：等菜单退场之后再执行。 */
type AfterMenu = (action: () => unknown) => () => void

interface TabFrameProps extends TabProps {
  icon: ReactNode
  title: string
  /** 只给标签名之外的信息；没有就不弹。悬停时才渲染，需要的数据可以在里面自己订阅。 */
  tooltip?: ReactNode
  italic?: boolean
  /** 图标与名称一起降灰，如 shell 已退出的终端。 */
  dimmed?: boolean
  /** 这种标签自己的菜单项，排在关闭组前面；打开菜单时才渲染。 */
  menu?: (after: AfterMenu) => ReactNode
  onDoubleClick?(): void
}

/** 标签的外框：选中、拖动、关闭与右键菜单，各种标签相同。方向键由标签栏统一处理。 */
export function TabFrame({
  tab, active, drop, onClose, icon, title, tooltip, italic, dimmed, menu, onDoubleClick
}: TabFrameProps) {
  const { panels } = useShell(),
    { t } = useCoreMessages(),
    node = useRef<HTMLDivElement>(null),
    [menuOpen, setMenuOpen] = useState(false),
    [menuOffset, setMenuOffset] = useState(0),
    after = useAfterMenu()
  const label = <span className={cn(TAB_TITLE_CLASS, italic && 'italic', dimmed && 'opacity-50')}>{title}</span>
  function openMenu() {
    setMenuOffset(hiddenLeft(node.current))
    setMenuOpen(true)
  }
  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <div
        ref={node}
        id={'panel-tab-' + tab.id}
        role="tab"
        aria-haspopup="menu"
        aria-selected={active}
        aria-controls={'panel-body-' + tab.id}
        aria-label={t('sidePanel.tabs.ariaLabel', { title })}
        data-side-panel-tab-id={tab.id}
        tabIndex={active ? 0 : -1}
        draggable
        className={cn('tab-strip-tab focus-ring group', drop && 'drop-target-' + drop)}
        onClick={() => panels.activate(tab.id)}
        onDoubleClick={onDoubleClick}
        onMouseDown={(e) => {
          // 中键只关标签：不移走焦点，也不进入系统的自动滚动
          if (e.button === 1) e.preventDefault()
        }}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault()
            panels.close([tab.id])
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          openMenu()
        }}
        onKeyDown={(e) => {
          if (isMenuKey(e)) {
            e.preventDefault()
            openMenu()
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            panels.activate(tab.id)
          }
        }}
        onDragStart={(e) => {
          panels.beginDrag(tab.id)
          e.dataTransfer.setData(TAB_DRAG_TYPE, tab.id)
          e.dataTransfer.effectAllowed = 'move'
          // 拖哪个激活哪个（与 VS Code 一致）
          panels.activate(tab.id)
        }}
        onDragEnd={panels.endDrag}
      >
        {/* 菜单锚定整个标签，不跟右键坐标 */}
        <DropdownMenuTrigger asChild>
          <span className="pointer-events-none absolute inset-0" aria-hidden="true" tabIndex={-1} />
        </DropdownMenuTrigger>
        <span className={cn('flex size-4 shrink-0 items-center justify-center', dimmed && 'opacity-50')}>{icon}</span>
        {tooltip ? (
          <Tooltip>
            <TooltipTrigger asChild>{label}</TooltipTrigger>
            <TooltipContent side="bottom" className="max-w-80 break-all">{tooltip}</TooltipContent>
          </Tooltip>
        ) : (
          label
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              tabIndex={-1}
              className={cn(
                'tab-strip-close focus-ring',
                active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
              )}
              aria-label={t('sidePanel.tabs.close')}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                onClose(tab.id)
              }}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <IconX className="size-3.5" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t('sidePanel.tabs.close')}</TooltipContent>
        </Tooltip>
      </div>
      <DropdownMenuContent
        side="bottom"
        align="start"
        alignOffset={menuOffset}
        className="min-w-44"
        aria-label={t('sidePanel.tabMenu.ariaLabel')}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          node.current?.focus({ preventScroll: true })
        }}
      >
        <TabMenuItems id={tab.id} own={menu} after={after} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** 独立成组件：菜单打开时才挂载，才跟随标签的增减。 */
function TabMenuItems({ id, own, after }: { id: string; own: TabFrameProps['menu']; after: AfterMenu }) {
  const { panels } = useShell(),
    { t } = useCoreMessages(),
    ids = useStore(panels.store, currentTabs).map((tab) => tab.id),
    others = ids.filter((other) => other !== id),
    right = ids.slice(ids.indexOf(id) + 1),
    close = (ids: readonly string[]) => after(() => panels.close(ids))
  return (
    <>
      {own?.(after)}
      <DropdownMenuItem onSelect={close([id])}>
        <span className="flex-1">{t('sidePanel.tabMenu.common.close')}</span>
        <ShortcutHint keys="mod+w" />
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!others.length} onSelect={close(others)}>
        <span className="flex-1">{t('sidePanel.tabMenu.common.closeOthers')}</span>
        <ShortcutHint keys="mod+alt+w" />
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!right.length} onSelect={close(right)}>
        <span className="flex-1">{t('sidePanel.tabMenu.common.closeRight')}</span>
      </DropdownMenuItem>
    </>
  )
}

/**
 * 先让菜单完成退场，再执行可能切换应用、卸载标签或弹出系统界面的动作，
 * 避免菜单与动作结果在同一帧争抢焦点和视觉层级。
 */
function useAfterMenu(): AfterMenu {
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return useCallback(
    (action) => () => {
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(action, MENU_ACTION_DELAY_MS)
    },
    []
  )
}

/** 标签左边被轨道裁掉多少：菜单从看得见的左缘弹出。 */
function hiddenLeft(tab: HTMLElement | null) {
  const track = tab?.closest('.tab-strip-track')
  return tab && track ? Math.max(0, track.getBoundingClientRect().left - tab.getBoundingClientRect().left) : 0
}
