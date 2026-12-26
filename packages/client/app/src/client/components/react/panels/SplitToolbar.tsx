import { memo, useLayoutEffect, useRef, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { usePanelSplit } from '@/composables/react/usePanelSplit'
import { useShell } from '@/composables/react/useShell'
import { isMac } from '@/lib/platform-info'
import { panelView } from '@/stores/react/panel-state'
import type { WorkspaceView } from '../layout/workspace-view'
import { Toolbar, ToolbarActions, ToolbarContent } from '../ui/Toolbar'
import { PanelControls } from './PanelControls'
import { TabsBar } from './TabsBar'

/**
 * 主列顶栏、标签栏、右栏按钮排成一行。标签栏的左缘压在下方的分界线上；按钮只有一份，始终在最右，
 * 右栏开合时不动、不丢焦点。
 */
export const SplitToolbar = memo(function SplitToolbar({ view, children }: { view: WorkspaceView; children: ReactNode }) {
  const { panels } = useShell(),
    { open, full, available } = useStore(
      panels.store,
      useShallow((s) => {
        const { open, full } = panelView(s)
        return { open, full, available: s.available }
      })
    ),
    // 收起时标签栏和内容一起淡出，淡完再撤掉
    leaving = useStore(panels.split.store, (s) => !!s.leaving),
    row = useRef<HTMLDivElement>(null),
    left = useRef(0)
  function place(split = panels.split.get()) {
    const node = row.current!,
      // 顶栏的左缘不一定和正文对齐（macOS 上要让开窗口按钮），按它自己的位置换算
      main = split && `${Math.max(0, panels.store.getState().left + split.at - left.current)}px`
    node.style.gridTemplateColumns = `minmax(0, ${main ?? '100%'}) minmax(0, 1fr) auto`
    const tabs = node.querySelector<HTMLElement>('.react-panel-tabs-toolbar')
    if (tabs) tabs.style.opacity = `${split?.shown ?? 1}`
  }
  useLayoutEffect(() => {
    const node = row.current!,
      measure = () => {
        left.current = node.getBoundingClientRect().left
        place()
      }
    measure()
    // 右缘不动，左缘移动就是变宽变窄：左栏收放时逐帧跟着
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  usePanelSplit(place)
  const size = isMac ? 'window' : 'page'
  // macOS 顶栏在横向窗口栏中伸展；其他平台位于纵向主列，不能分走正文高度。
  return (
    <div ref={row} className={`grid min-w-0 ${isMac ? 'flex-1' : 'shrink-0'}`}>
      <Toolbar
        className={'overflow-x-clip' + (available && !open ? ' pe-1.5' : '')}
        size={size}
        // 顶栏左侧整条交给功能的页签条（如自选）时，按页签条排版
        tabs={!!view.toolbar && 'tabs' in view.toolbar}
        divided={isMac && !!view.toolbar}
        {...(full ? { hidden: true, inert: '' } : {})}
      >
        <ToolbarContent>{children}</ToolbarContent>
      </Toolbar>
      {(open || leaving) && (
        <Toolbar
          className="react-panel-tabs-toolbar col-start-2 overflow-x-clip pe-1.5"
          size={size}
          tabs
          divided={!full}
          {...(open ? {} : { inert: '', 'aria-hidden': true })}
        >
          <ToolbarContent>
            <TabsBar mainTab={view.sidePanel} />
          </ToolbarContent>
        </Toolbar>
      )}
      {available && (
        <Toolbar className="col-start-3 ps-0" size={size} tabs>
          <ToolbarActions>
            <PanelControls />
          </ToolbarActions>
        </Toolbar>
      )}
    </div>
  )
})
