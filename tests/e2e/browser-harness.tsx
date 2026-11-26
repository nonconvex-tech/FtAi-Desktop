import { createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { useStore } from 'zustand'
import { PanelWorkspace } from '@/components/react/panels/PanelWorkspace'
import { BrowserLayer } from '@/components/react/chat/Browser'
import { TabsBar } from '@/components/react/panels/TabsBar'
import { browserGuestService } from '@/services/browser-guest.service'
import { browserAgentService } from '@/services/browser-agent.service'
import { browserExternalService } from '@/services/browser-external.service'
import { persistenceService, browserStorageService } from '@/services'
import { panelPreferencesService } from '@/services/panel-preferences.service'
import { browserLocalServicesService } from '@/services/browser-local-services.service'
import { windowChromeService } from '@/services/window-chrome.service'
import { createHarness, harnessServices } from './application-harness'
import './browser-harness.css'
import '@/styles/react-browser.css'
import '@/styles/react-panels.css'

async function main() {
  const f = harnessServices()
  const context = await createHarness({ ...f.services,
    browserRuntime: { ...f.services.browserRuntime, guest: browserGuestService, agent: browserAgentService, chromeEnabled: false },
    foundation: { ...f.services.foundation, persistence: persistenceService },
    browserSettings: {
      persistence: persistenceService, guest: browserGuestService, storage: browserStorageService,
      chrome: browserExternalService, chromeEnabled: false,
      permissions: { listSitePermissions: async () => [], revokeSitePermission: async () => {} },
      local: browserLocalServicesService, window: windowChromeService, openExternal: async () => {},
    },
  }, { panelPreferences: panelPreferencesService })
  const { app, shell } = context
  await app.foundation.preferences.setLocale('zh-CN')
  // 使用独立本机草稿的聊天作用域；新建菜单与快捷键均走产品面板，不读真实会话。
  const open = (url: string) => shell.panels.openBrowser('side', undefined, url)
  open(new URL(location.href).searchParams.get('url') ?? 'about:blank')
  shell.panels.toggleFullView()
  function View() {
    useStore(shell.panels.store)
    useStore(app.browserRuntime.store)
    const scope = shell.panels.current()
    const tabs = scope.side.filter(tab => tab.kind === 'browser')
    return <main className="flex h-screen min-h-0 flex-col bg-background text-foreground">
      <nav className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-2"><TabsBar surface="side" /><span data-e2e-tab-count>{tabs.length}</span></nav>
      <PanelWorkspace view={{ key: "browser-proof", component: () => null, context: "chat", toolbar: null }} hidden={false}><div /></PanelWorkspace>
      <BrowserLayer visible />
    </main>
  }
  const root = createRoot(document.getElementById('app')!)
  root.render(context.wrap(h(View)))
  Object.assign(window, { __ftaiBrowserE2E: {
    setLocale: app.foundation.preferences.setLocale,
    setOnline: app.browserSettings!.setOnline,
    // 旧夹具的第二个布尔参数是 reveal；两条入口都新建并选中，不是复用当前页。
    openTab: (url: string) => open(url), openActiveTab: (url: string) => open(url),
    diagnostics: () => ({ tabs: [...app.browserRuntime.store.getState().tabs.values()], frames: [...document.querySelectorAll("webview")].map(frame => ({ src: frame.getAttribute("src"), tab: frame.parentElement?.dataset.browserTabId })) }),
    activeTabUrl: () => app.browserRuntime.store.getState().tabs.get(shell.panels.current().sideActive ?? '')?.url ?? null,
    setActiveFavicon(url: string) {
      const state = app.browserRuntime.store.getState(), id = shell.panels.current().sideActive, tab = id ? state.tabs.get(id) : undefined
      if (tab) app.browserRuntime.store.setState({ tabs: new Map(state.tabs).set(tab.id, { ...tab, faviconUrl: url }) })
    },
  } })
  window.addEventListener('beforeunload', () => { root.unmount(); context.dispose() }, { once: true })
}
void main()
