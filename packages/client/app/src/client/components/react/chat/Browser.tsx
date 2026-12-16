import { useCallback, useLayoutEffect, useRef } from 'react'
import { useStore } from 'zustand'
import { IconLayoutSidebarRightCollapse, IconX } from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { BROWSER_BLANK_URL } from '@shared/browser/browser-navigation'
import { resolveBrowserFailure } from '@/lib/browser/browser-error'
import { Button } from '../ui/Button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/Tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

/** 层永不放进 hidden/inert 的主内容；StrictMode 只重复几何观察，Guest 由应用销毁。 */
export function BrowserLayer({ visible }: { visible: boolean }) {
  const { browserRuntime } = useApplication()
  const bind = useCallback((element: HTMLDivElement | null) => { if (element) browserRuntime.setLayer(element) }, [browserRuntime])
  useLayoutEffect(() => {
    const sync = () => browserRuntime.scheduleSyncGeometry()
    window.addEventListener('resize', sync)
    return () => { window.removeEventListener('resize', sync) }
  }, [browserRuntime])
  useLayoutEffect(() => { browserRuntime.syncGeometry() }, [browserRuntime, visible])
  return <div ref={bind} data-react-browser-layer className="pointer-events-none" />
}

export function BrowserPanel() {
  const application = useApplication(), { browserRuntime, workspace } = application, { t } = useCoreMessages(), host = useRef<HTMLDivElement>(null)
  useStore(workspace.store, state => state.currentSessionId)
  useStore(application.sideChats.store)
  const state = useStore(browserRuntime.store)
  const sessionId = application.browserPanelSession()
  const tabs = [...state.tabs.values()].filter(tab => tab.sessionId === sessionId)
  const active = tabs.find(tab => tab.id === state.active.get(sessionId ?? ''))
  const open = !!sessionId && state.panels.has(sessionId) && !!active
  useLayoutEffect(() => {
    browserRuntime.setHost(host.current, open)
    if (!host.current) return
    const resize = new ResizeObserver(() => browserRuntime.scheduleSyncGeometry())
    resize.observe(host.current)
    return () => { resize.disconnect(); browserRuntime.setHost(null, false) }
  }, [browserRuntime, open, active?.id])
  if (!open || !active) return null
  const failure = active.failure ? resolveBrowserFailure(active.failure.code, active.failure.description) : undefined
  return <Tabs asChild value={active.id} onValueChange={id => browserRuntime.select(id)}><aside className="react-browser-panel flex min-h-0 min-w-0 flex-col" aria-label={t('sidePanel.tabs.browser')}>
    <div className="page-toolbar page-toolbar-panel shrink-0"><TabsList className="flex-1 overflow-x-auto" aria-label={t('sidePanel.tabs.label')}>
      {tabs.map(tab => <TabsTrigger key={tab.id} value={tab.id} className="min-w-0 shrink" title={tab.url}><span className="truncate">{tab.url === BROWSER_BLANK_URL ? t('sidePanel.browser.newTab') : tab.title}</span></TabsTrigger>)}
    </TabsList><Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={t('sidePanel.tabs.close')} onClick={() => browserRuntime.closeTab(active.id)}><IconX aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t('sidePanel.tabs.close')}</TooltipContent></Tooltip>
      <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={t('chat.mcpApp.exitSidePanel')} onClick={() => browserRuntime.showPanel(active.sessionId, false)}><IconLayoutSidebarRightCollapse aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{t('chat.mcpApp.exitSidePanel')}</TooltipContent></Tooltip>
    </div>
    <TabsContent ref={host} value={active.id} tabIndex={-1} data-react-browser-host className="relative flex-1">
      {failure && <div role="status" className="absolute inset-0 overflow-auto bg-background p-6 text-xs text-muted-foreground"><h3 className="text-sm font-medium text-foreground">{t('sidePanel.browser.error.title.'+failure.title)}</h3><p className="mt-2 break-all">{active.url}</p><p className="mt-2">{failure.errorCode}</p></div>}
    </TabsContent>
  </aside></Tabs>
}
