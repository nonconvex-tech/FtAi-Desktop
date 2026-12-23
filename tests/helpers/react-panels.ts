import { vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import type { PanelPreferencesSnapshot } from '@/services/panel-preferences.service'
import { hostSession } from './react-application'
import { workbenchFixture } from './react-workbench'
import { foundationBrowser, flushFoundation } from './foundation-browser'
export async function panelsFixture(
  cleanup: (() => void)[],
  saved: Partial<PanelPreferencesSnapshot> = {},
  layoutSaved?: { width: string | null; open: boolean },
  /** 要多装的应用服务（如能力中心、定时任务）与外壳服务（如侧栏的选目录）。 */
  extra: { app?: Partial<Parameters<typeof createApplication>[0]>; shell?: Parameters<typeof createShell>[3] } = {}
) {
  if (typeof document === 'undefined' || !document.createElement) foundationBrowser()
  else vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  const f = workbenchFixture(),
    app = createApplication({ ...f.services, workbench: f.workbench, ...extra.app })
  await app.ready
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('a', { cwd: '/repo' }), hostSession('b', { cwd: '/other' })],
    sideChats: []
  })
  app.workspace.selectSession('a')
  const registry = createFeatureRegistry(),
    features = createFeatureHost(registry, app)
  features.start()
  const prefs = {
    read: () => ({
      scopes: {},
      openScopes: [],
      ratio: 0.35,
      skipSideChatConfirmation: false,
      ...saved
    }),
    writeScopes: vi.fn(),
    writeOpenScopes: vi.fn(),
    writeRatio: vi.fn(),
    writeSkipSideChatConfirmation: vi.fn()
  }
  const closeWindow = vi.fn(async () => {}),
    layoutPreferences = layoutSaved
      ? { read: () => layoutSaved, writeWidth: vi.fn(), writeOpen: vi.fn() }
      : undefined,
    shell = createShell(app, features, closeWindow, { panelPreferences: prefs, layoutPreferences, ...extra.shell })
  cleanup.push(() => {
    shell.dispose()
    features.dispose()
    registry.dispose()
    app.dispose()
  })
  await flushFoundation()
  return { ...f, app, registry, features, shell, panels: shell.panels, prefs, closeWindow }
}
export function panelFeature(
  f: Awaited<ReturnType<typeof panelsFixture>>,
  id = 'terminal',
  surfaces: ('side' | 'bottom')[] = ['side']
) {
  const dispose = vi.fn(),
    focus = vi.fn()
  const remove = f.registry.register({
    id,
    name: () => id,
    description: () => id,
    sidePanelTab: {
      component: () => null,
      icon: () => null,
      title: () => id,
      surfaces,
      create: { label: () => id, available: () => true, data: () => ({ text: '' }) },
      persist: { save: (data) => data, restore: (data) => data },
      dispose,
      focus
    }
  })
  return { remove, dispose, focus }
}