import type { FeatureTab } from '@ftai/plugin-sdk/features'
import { parseBrowserTabKeep } from '@/lib/browser/agent/browser-tab-lease'
import { featureKey, isFeatureKey } from '@/lib/feature-ids'
import { resolveFileReference } from '@/lib/local-file-reference'
import { logger } from '@/lib/logger'
import { supportsSidePanel } from '@/lib/panel-tabs'
import { genId } from '@/lib/utils'
import { resolveSessionWorkspace } from '@/lib/workspace'
import { BROWSER_BLANK_URL, isAllowedBrowserTabUrl } from '@shared/browser/browser-navigation'
import { normalizeSiteOrigin } from '@shared/browser/browser-site-origin'
import { chatScopeKey, isChatScope, ownerOfScope } from '../side-panel-scope'
import type { ReactApplication } from './application'
import type { FeatureHost } from './feature-host'
import { featureTabValue, type PanelTab } from './panel-state'

/** 资源当前该有的一个标签；`after` 是排在哪个标签后面。 */
interface PanelResource {
  key: string
  tab: PanelTab
  after?: string
}
/** 快照里的一项；来源是磁盘，字段都不可信。 */
export type SavedTab = Record<string, unknown>

/**
 * 一种标签与它背后资源的全部关系。面板只管标签的位置与选中；加一种标签只在这里加一项。
 * 没有的能力不写：文件和更改没有会从面板之外打开的资源，MCP App 与侧聊不跨重启保存。
 */
interface PanelKind<T extends PanelTab> {
  /** 资源现在该有哪些标签。资源由各自的 store 持有，也会从面板之外打开。 */
  resources?(): PanelResource[]
  /** 标签该在哪个作用域：资源换了会话就跟过去，没了是 null；不给或 undefined 是留在原处。 */
  home?(tab: T): string | null | undefined
  /** 成为当前标签时告诉资源的主人。 */
  select?(tab: T): void
  /** 关掉标签时释放资源。 */
  release?(tab: T): void
  /** 存进快照的内容；undefined 是这一个不存。 */
  save?(tab: T): SavedTab | undefined
  /** 从快照恢复；`side` 是作用域里已有的标签，重复的与不认识的返回 undefined。 */
  restore?(item: SavedTab, key: string, side: readonly PanelTab[], fromSnapshot: boolean): T | undefined
  /** 会话接替（如编辑重发）后，标签改属新会话。 */
  transfer?(tab: T, from: string, to: string): T
}
type TabOf<K extends PanelTab['kind']> = Extract<PanelTab, { kind: K }>

export function createPanelKinds(app: ReactApplication, features: FeatureHost) {
  const scopeFor = (ownerId: string) =>
    isFeatureKey(ownerId) ? ownerId : chatScopeKey(app.sideChats.sourceOf(ownerId) ?? ownerId)
  const registrations = () => features.registry.store.getState().registrations
  const { browserRuntime, mcpApps, sideChats, subAgents } = app

  const browser: PanelKind<TabOf<'browser'>> = {
    resources: () =>
      [...browserRuntime.store.getState().tabs.values()].map((tab) => ({
        key: scopeFor(tab.sessionId),
        tab: { id: tab.id, kind: 'browser', ownerId: tab.sessionId },
        after: tab.openerId
      })),
    home(tab) {
      const source = browserRuntime.store.getState().tabs.get(tab.id)
      return source ? scopeFor(source.sessionId) : null
    },
    select: (tab) => browserRuntime.select(tab.id),
    release: (tab) => browserRuntime.closeTab(tab.id),
    save(tab) {
      const source = browserRuntime.store.getState().tabs.get(tab.id)
      // 空白新标签页和等待下载终态自动关闭的未提交占位标签都不写进持久化快照。
      if (!source || source.url === BROWSER_BLANK_URL || source.pendingDownloadId) return
      const agent = source.openedBy === 'agent'
      return {
        kind: 'browser',
        id: source.id,
        url: source.url,
        title: source.title,
        faviconUrl: source.faviconUrl,
        openedBy: agent ? 'agent' : undefined,
        userSiteOrigin: agent ? undefined : source.userSiteOrigin,
        // agent 标签的「留下」标记与「显示过」随快照保存：重启后交付或用户看过的标签被用到，也不该在轮末被当作临时页关掉。
        // 没有时不带这两个键
        ...(agent && source.keep ? { keep: source.keep } : {}),
        ...(agent && source.displayed ? { displayed: true } : {})
      }
    },
    restore(item, key, _side, fromSnapshot) {
      if (typeof item.url !== 'string' || !isAllowedBrowserTabUrl(item.url)) return
      const ownerId = ownerOfScope(key),
        agent = item.openedBy === 'agent'
      const id =
        typeof item.id === 'string' &&
        /^browser:[0-9a-z]{1,16}$/.test(item.id) &&
        !browserRuntime.store.getState().tabs.has(item.id)
          ? item.id
          : genId('browser:')
      const tab = browserRuntime.openUserTab(ownerId, item.url, {
        id,
        fromSnapshot,
        title: typeof item.title === 'string' ? item.title.slice(0, 4096) : '',
        faviconUrl: typeof item.faviconUrl === 'string' ? item.faviconUrl : null,
        openedBy: agent ? 'agent' : 'user',
        userSiteOrigin: agent ? undefined : normalizeSiteOrigin(item.userSiteOrigin) ?? undefined,
        keep: agent ? parseBrowserTabKeep(item.keep) : undefined,
        displayed: agent && item.displayed === true ? true : undefined
      })
      return tab ? { id: tab.id, kind: 'browser', ownerId } : undefined
    }
  }

  const mcpApp: PanelKind<TabOf<'mcpApp'>> = {
    resources: () =>
      [...mcpApps.store.getState().entries.values()].flatMap((entry) =>
        entry.mode === 'fullscreen' && entry.phase !== 'failed'
          ? [{
              key: scopeFor(entry.sessionId),
              tab: { id: 'mcp:' + entry.instanceId, kind: 'mcpApp' as const, key: entry.key, ownerId: entry.sessionId }
            }]
          : []
      ),
    home(tab) {
      const entry = mcpApps.store.getState().entries.get(tab.key)
      return entry?.mode === 'fullscreen' ? scopeFor(entry.sessionId) : null
    },
    select: (tab) => mcpApps.setMode(tab.key, 'fullscreen'),
    release: (tab) => mcpApps.setMode(tab.key, 'inline')
  }

  const sideChat: PanelKind<TabOf<'sideChat'>> = {
    resources: () =>
      [...sideChats.store.getState().tabs.values()].map((tab) => ({
        key: chatScopeKey(tab.sourceId),
        tab: { id: tab.id, kind: 'sideChat', sourceId: tab.sourceId }
      })),
    home(tab) {
      const source = sideChats.store.getState().tabs.get(tab.id)
      return source ? chatScopeKey(source.sourceId) : null
    },
    select: (tab) => sideChats.show(tab.id),
    release: (tab) => void sideChats.close(tab.id)
  }

  // 子 Agent 的标签在它结束后仍可回看，不随资源消失；这里只登记正打开的那一个
  const subAgent: PanelKind<TabOf<'subAgent'>> = {
    resources() {
      const { panel } = subAgents.store.getState()
      if (!panel) return []
      const { sessionId, parentId, label, cwd } = panel
      return [{ key: chatScopeKey(parentId), tab: { id: 'sub-agent:' + sessionId, kind: 'subAgent', sessionId, parentId, label, cwd } }]
    },
    select: (tab) => void subAgents.open(tab),
    release: (tab) => subAgents.forget(tab.sessionId),
    save: ({ kind, sessionId, label }) => ({ kind, sessionId, label }),
    restore(item, key) {
      const sessionId = typeof item.sessionId === 'string' ? item.sessionId.trim() : ''
      if (!sessionId || !isChatScope(key)) return
      const parentId = ownerOfScope(key)
      return {
        id: 'sub-agent:' + sessionId,
        kind: 'subAgent',
        sessionId,
        parentId,
        label: typeof item.label === 'string' && item.label.trim() ? item.label : sessionId,
        cwd: resolveSessionWorkspace(app.workspace.getSession(parentId), [...app.workspace.store.getState().projects]).cwd
      }
    }
  }

  const file: PanelKind<TabOf<'file'>> = {
    release: (tab) => app.workbench?.forgetReading(tab.id),
    save: ({ kind, path }) => ({ kind, path }),
    restore({ path }, key, side) {
      if (typeof path !== 'string' || (path && resolveFileReference(path).kind !== 'local') || !isChatScope(key)) return
      if (side.some((tab) => tab.kind === 'file' && tab.path === path)) return
      return { id: genId('file:'), kind: 'file', ownerId: ownerOfScope(key), path }
    },
    transfer: (tab, from, to) => (tab.ownerId === from ? { ...tab, ownerId: to } : tab)
  }

  const review: PanelKind<TabOf<'review'>> = {
    save: ({ kind }) => ({ kind }),
    restore(_item, key, side) {
      if (!isChatScope(key) || side.some((tab) => tab.kind === 'review')) return
      return { id: genId('review:'), kind: 'review', ownerId: ownerOfScope(key) }
    },
    transfer: (tab, from, to) => (tab.ownerId === from ? { ...tab, ownerId: to } : tab)
  }

  /** 插件的回调可能抛错：记下来，用 `fallback` 代替。 */
  function guarded<T, F>(action: string, kind: unknown, run: () => T, fallback: F): T | F {
    try {
      return run()
    } catch (error) {
      logger.warn(`[react:panels] feature ${action} failed`, { kind, error })
      return fallback
    }
  }
  const feature: PanelKind<Extract<PanelTab, { registration: unknown }>> = {
    home: (tab) => (registrations().includes(tab.registration) ? undefined : null),
    release(tab) {
      guarded('dispose', tab.kind, () => tab.registration.feature.sidePanelTab?.dispose?.(featureTabValue(tab)), undefined)
    },
    save(tab) {
      const persist = tab.registration.feature.sidePanelTab?.persist
      return persist && guarded('snapshot', tab.kind, () => ({ kind: tab.kind, data: persist.save(tab.data) }), undefined)
    },
    restore(item, key, side) {
      const registration = registrations().find((r) => featureKey(r.feature.id) === item.kind),
        spec = registration?.feature.sidePanelTab,
        { data: saved } = item
      if (!registration || !spec?.persist || !supportsSidePanel(spec.surfaces) || !isRecord(saved)) return
      if (spec.singleton && side.some((tab) => tab.kind === item.kind)) return
      const { persist } = spec
      const data = guarded('restore', item.kind, () =>
        persist.restore(saved, isChatScope(key) ? { sessionId: ownerOfScope(key) } : undefined), null)
      if (data === null) return
      return { id: genId('feature-tab:'), kind: item.kind as FeatureTab['kind'], data, registration }
    },
    transfer(tab, from, to) {
      const move = tab.registration.feature.sidePanelTab?.transferSession,
        data = move ? guarded('transfer', tab.kind, () => move(tab.data, from, to), tab.data) : tab.data
      return data === tab.data ? tab : { ...tab, data }
    }
  }

  const core: Record<string, PanelKind<PanelTab> | undefined> = {
    browser, mcpApp, sideChat, subAgent,
    // 没有工作台时文件与更改打不开，快照里的原样留着
    ...(app.workbench ? { file, review } : {})
  }
  const of = (kind: unknown): PanelKind<PanelTab> | undefined =>
    typeof kind !== 'string' ? undefined : isFeatureKey(kind) ? feature : core[kind]
  return {
    scopeFor,
    of,
    resources: () => [browser, mcpApp, sideChat, subAgent].flatMap((kind) => kind.resources!()),
    /** 这一项此刻能不能恢复；不能的（插件还没注册等）留在快照里等着。 */
    restorable: (kind: unknown) =>
      typeof kind === 'string' && isFeatureKey(kind)
        ? registrations().some((r) => featureKey(r.feature.id) === kind)
        : !!of(kind)?.restore
  }
}
export type PanelKinds = ReturnType<typeof createPanelKinds>
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
