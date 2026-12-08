import { onRemoteDevice } from '@/lib/session-location'
import { createStore } from 'zustand/vanilla'
import type { FeatureTab, TabSurface } from '@ftai/plugin-sdk/features'
import type { PanelPreferencesService } from '@/services/panel-preferences.service'
import { createLifetime } from '@/lib/lifetime'
import { genId } from '@/lib/utils'
import { logger } from '@/lib/logger'
import { resolveFileReference } from '@/lib/local-file-reference'
import { resolveSessionWorkspace, isPathWithin } from '@/lib/workspace'
import { normalizeScopeKey, chatScopeKey } from '../side-panel-scope'
import { adjacentFullViewItem, oppositeSide, type WorkspacePane } from '@/lib/workspace-layout'
import {
  changePanelRatioFromWidth,
  defaultChangePanelWidth
} from '@/lib/app-layout'
import { isAllowedBrowserTabUrl, BROWSER_BLANK_URL } from '@shared/browser/browser-navigation'
import { normalizeSiteOrigin } from '@shared/browser/browser-site-origin'
import { parseBrowserTabKeep } from '@/lib/browser/agent/browser-tab-lease'
import type { ReactApplication } from './application'
import { shownSessionId } from './automations'
import type { FeatureHost } from './feature-host'
import type { FeatureRegistration } from './features'

export type PanelTab =
  | { id: string; kind: 'browser'; ownerId: string }
  | { id: string; kind: 'file'; ownerId: string; path: string; preview?: boolean; line?: number; revealSeq?: number }
  | { id: string; kind: 'review'; ownerId: string; turnId?: string; path?: string; revealSeq?: number }
  | { id: string; kind: 'mcpApp'; key: string; ownerId: string }
  | { id: string; kind: 'sideChat'; sourceId: string }
  | {
      id: string
      kind: 'subAgent'
      sessionId: string
      parentId: string
      label: string
      cwd: string
    }
  | (FeatureTab & { registration: FeatureRegistration })
export interface PanelScopeState {
  side: readonly PanelTab[]
  bottom: readonly PanelTab[]
  sideActive: string | null
  bottomActive: string | null
  open: boolean
  bottomOpen: boolean
  /** 文件预览标签右侧的工作区目录树开关；对齐 Codex 默认收起，避免单文件预览被目录树挤占。 */
  treeOpen: boolean
  /** 审阅面板右侧的改动过滤树开关；与文件目录树独立，默认展开以便查看本轮改动列表。 */
  reviewTreeOpen: boolean
}
/** SDK 只接收声明过的标签值，注册所有者与代际记录留在核心内部。 */
export function featureTabValue(tab: FeatureTab): FeatureTab {
  return { id: tab.id, kind: tab.kind, data: tab.data }
}
interface StoredList {
  tabs: unknown[]
  activeIndex: number
}
interface RawScope {
  tabs?: unknown
  activeIndex?: unknown
  bottom?: unknown
  [key: string]: unknown
}
interface Closed {
  tab: unknown
  surface: TabSurface
  index: number
  rightIds: string[]
}
const empty = (): PanelScopeState => ({
  side: [],
  bottom: [],
  sideActive: null,
  bottomActive: null,
  open: false,
  bottomOpen: false,
  treeOpen: false,
  // 变更文件树默认收起释放 Diff 阅读宽度，顶栏 HoverCard 提供即时快跳。
  reviewTreeOpen: false
})
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
/** 右栏宽度比例的含义照 Codex：在最窄与最宽之间的位置，0 = 最窄、1 = 最宽。 */
const clampRatio = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0)
/**
 * 旧版按「占工作区的比例」画出来的右栏宽度，只用来把旧偏好换成同样的宽度。
 * 旧版的规则：比例按 0.1～0.9 读，宽度夹在 280 与「工作区的 65%、给对话留 440」两者中更小的那个之间。
 */
function legacyChangePanelWidth(ratio: number, workspaceWidth: number) {
  const max = Math.max(0, Math.min(workspaceWidth * 0.65, workspaceWidth - 440)),
    min = Math.min(280, max)
  return Math.min(max, Math.max(min, Math.round(workspaceWidth * Math.max(0.1, Math.min(0.9, ratio)))))
}

/**
 * 应用实例持有标签顺序与布局；只引用资源句柄，不接管 Guest、iframe、侧聊运行。
 * 所有作用域使用同一套移动/关闭规则，后台更新不能根据“当前会话”猜资源的归属。
 */
export function createPanels(
  app: ReactApplication,
  features: FeatureHost,
  preferences?: PanelPreferencesService
) {
  const lifetime = createLifetime((error) => logger.error('[react:panels] cleanup failed', error))
  let saved = preferences?.read()
  const raw = new Map<string, RawScope>()
  for (const [key, value] of Object.entries(saved?.scopes ?? {})) {
    const normalized = normalizeScopeKey(key)
    if (normalized && record(value)) raw.set(normalized, value)
  }
  const openScopes = new Set(
    (saved?.openScopes ?? []).map(normalizeScopeKey).filter((key): key is string => !!key)
  )
  // 右栏比例要等第一次量到工作区尺寸才定得下来（照 Codex 挂载时按当时的宽度算一次）：
  // 存过新含义的比例直接用；只存过旧版「占工作区的比例」时换成同样的像素宽度再转成新比例并写回；
  // 都没有时按默认宽度算，这次运行里固定下来、不写偏好，拖过才写。
  const savedPanelRatio = saved?.panelRatio ?? Number.NaN
  let pendingRatio: { legacy: number } | null = Number.isFinite(savedPanelRatio)
    ? null
    : { legacy: saved?.ratio ?? Number.NaN }
  const store = createStore(() => ({
    scopes: new Map<string, PanelScopeState>() as ReadonlyMap<string, PanelScopeState>,
    scopeKey: null as string | null,
    /** 主列正在显示的会话，见 `mainSessionId()`；放进状态是为了让界面能订阅它的变化。 */
    mainSessionId: null as string | null,
    available: false,
    bottomAvailable: false,
    contentSide: saved?.contentSide ?? 'right',
    ratio: clampRatio(savedPanelRatio),
    fullView: false,
    mainViewActive: false,
    focusedSurface: 'side' as TabSurface,
    dragging: null as { id: string; scopeKey: string; surface: TabSurface } | null,
    dropSurface: null as TabSurface | null,
    focusRevision: 0,
    closePrompt: [] as string[],
    skipSideChatConfirmation: saved?.skipSideChatConfirmation ?? false,
    width: 0,
    height: 0,
    left: 0,
    top: 0,
    dockHeight: 240,
    autoCollapsed: false,
    /** 正在拖右栏手柄：拖动中右栏收起或进完整视图时手柄也要留着，才能拖回来（照 Codex）。 */
    resizing: false
  }))
  saved = undefined
  const closed = new Map<string, Closed[]>(),
    restored = new Set<string>(),
    initializedFeatures = new Set<string>(),
    restoredFeatureItems = new WeakMap<object, FeatureRegistration>()
  let coreView: 'chat' | 'capabilities' | 'automations' = 'chat'
  let syncing = false,
    dirty = false,
    suppressReveal = false,
    active = true,
    persistQueued = false,
    transferring = false
  const current = () =>
    store.getState().scopeKey
      ? store.getState().scopes.get(store.getState().scopeKey!) ?? empty()
      : empty()
  const find = (id: string) => {
    for (const [key, scope] of store.getState().scopes)
      for (const surface of ['side', 'bottom'] as const) {
        const tab = scope[surface].find((tab) => tab.id === id)
        if (tab) return { key, scope, surface, tab }
      }
    return undefined
  }
  function writeScope(key: string, value: PanelScopeState) {
    if (lifetime.disposed) return
    store.setState({ scopes: new Map(store.getState().scopes).set(key, value) })
    schedulePersist()
  }
  function patchScope(key: string, patch: Partial<PanelScopeState>) {
    writeScope(key, { ...(store.getState().scopes.get(key) ?? empty()), ...patch })
  }
  function schedulePersist() {
    if (persistQueued || !preferences || lifetime.disposed) return
    persistQueued = true
    queueMicrotask(() => {
      persistQueued = false
      if (!lifetime.disposed) persist()
    })
  }
  function serialize(tab: PanelTab): unknown | undefined {
    if (tab.kind === 'file') return { kind: tab.kind, path: tab.path }
    if (tab.kind === 'review') return { kind: tab.kind }
    if (tab.kind === 'browser') {
      const source = app.browserRuntime.store.getState().tabs.get(tab.id)
      if (!source || source.url === BROWSER_BLANK_URL) return undefined
      return (
        {
          kind: 'browser',
          id: source.id,
          url: source.url,
          title: source.title,
          faviconUrl: source.faviconUrl,
          openedBy: source.openedBy === 'agent' ? 'agent' : undefined,
          userSiteOrigin: source.openedBy !== 'agent' ? source.userSiteOrigin : undefined,
          // agent 标签的「留下」标记与「显示过」随快照保存：重启后交付或用户看过的标签被用到，也不该在轮末被当作临时页关掉。
          // 没有时不带这两个键
          ...(source.openedBy === 'agent' && source.keep ? { keep: source.keep } : {}),
          ...(source.openedBy === 'agent' && source.displayed ? { displayed: true } : {})
        }
      )
    }
    if (tab.kind === 'subAgent')
      return { kind: tab.kind, sessionId: tab.sessionId, label: tab.label }
    if ('registration' in tab) {
      try {
        return tab.registration.feature.sidePanelTab?.persist
          ? { kind: tab.kind, data: tab.registration.feature.sidePanelTab.persist.save(tab.data) }
          : undefined
      } catch (error) {
        logger.warn('[react:panels] feature snapshot failed', { kind: tab.kind, error })
        return undefined
      }
    }
    return undefined
  }
  function persist() {
    if (!preferences) return
    const scopes: Record<string, unknown> = Object.fromEntries(raw)
    for (const [key, scope] of store.getState().scopes) {
      const original = raw.get(key) ?? {}
      // 这里不处理的标签（没有工作台时的文件、审阅，尚未注册的插件标签等）原样保留，写回时不能抹掉用户数据。
      const list = (surface: TabSurface): StoredList => {
        const originalList =
          surface === 'side' ? original : record(original.bottom) ? original.bottom : {}
        const deferred = (Array.isArray(originalList.tabs) ? originalList.tabs : []).filter(
          (item) =>
            record(item) &&
            !['browser', 'subAgent', ...(app.workbench ? ['file', 'review'] : [])].includes(String(item.kind)) &&
            !(
              typeof item.kind === 'string' &&
              item.kind.startsWith('feature:') &&
              features.registry.store
                .getState()
                .registrations.some((r) => 'feature:' + r.feature.id === item.kind)
            )
        )
        const tabs: unknown[] = [],
          selected = scope[(surface + 'Active') as 'sideActive' | 'bottomActive']
        let activeIndex = 0
        for (const tab of scope[surface]) {
          const value = serialize(tab)
          if (value === undefined) continue
          if (tab.id === selected) activeIndex = tabs.length
          tabs.push(value)
        }
        return { tabs: [...tabs, ...deferred], activeIndex }
      }
      scopes[key] = {
        ...original,
        ...list('side'),
        bottom: list('bottom'),
        fileTreeOpen: scope.treeOpen,
        reviewTreeOpen: scope.reviewTreeOpen
      }
    }
    try {
      preferences.writeScopes(scopes)
      preferences.writeOpenScopes([...openScopes])
    } catch (error) {
      logger.warn('[react:panels] preferences failed', error)
    }
  }
  const parent = (ownerId: string) => app.sideChats.sourceOf(ownerId) ?? ownerId
  const scopeFor = (ownerId: string) =>
    ownerId.startsWith('feature:') ? ownerId : chatScopeKey(parent(ownerId))
  function add(
    key: string,
    tab: PanelTab,
    reveal = false,
    surface: TabSurface = 'side',
    after?: string
  ) {
    const existing = find(tab.id)
    if (existing && existing.key !== key) {
      surface = existing.surface
      const wasActive =
        existing.scope[(surface + 'Active') as 'sideActive' | 'bottomActive'] === tab.id
      const wasOpen = surface === 'side' ? existing.scope.open : existing.scope.bottomOpen
      removeNow([tab.id], false)
      reveal = reveal || (wasActive && wasOpen)
    }
    const scope = store.getState().scopes.get(key) ?? { ...empty(), open: openScopes.has(key) }
    if (!scope.side.some((t) => t.id === tab.id) && !scope.bottom.some((t) => t.id === tab.id)) {
      const tabs = [...scope[surface]],
        index = after ? tabs.findIndex((t) => t.id === after) : -1
      tabs.splice(index >= 0 ? index + 1 : tabs.length, 0, tab)
      writeScope(key, {
        ...scope,
        [surface]: tabs,
        [surface + 'Active']: reveal
          ? tab.id
          : scope[(surface + 'Active') as 'sideActive' | 'bottomActive'] ?? tab.id
      })
    }
    if (existing && existing.key === key) {
      const old = existing.tab
      const changed =
        old.kind === 'browser' && tab.kind === 'browser'
          ? old.ownerId !== tab.ownerId
          : old.kind === 'mcpApp' && tab.kind === 'mcpApp'
            ? old.key !== tab.key || old.ownerId !== tab.ownerId
            : old.kind === 'sideChat' && tab.kind === 'sideChat'
              ? old.sourceId !== tab.sourceId
              : old.kind === 'subAgent' && tab.kind === 'subAgent'
                ? old.parentId !== tab.parentId || old.cwd !== tab.cwd || old.label !== tab.label
                : false
      if (changed)
        patchScope(key, {
          [existing.surface]: existing.scope[existing.surface].map((t) =>
            t.id === tab.id ? tab : t
          )
        })
    }
    if (reveal && !suppressReveal) activate(tab.id)
  }
  function activate(id: string) {
    const found = find(id)
    if (!found || lifetime.disposed) return false
    const { key, surface, tab } = found
    patchScope(key, {
      [surface + 'Active']: id,
      ...(surface === 'side' ? { open: true } : { bottomOpen: true })
    })
    if (surface === 'side') {
      openScopes.add(key)
      store.setState({ mainViewActive: false, autoCollapsed: false })
    }
    store.setState((s) => ({ focusedSurface: surface, focusRevision: s.focusRevision + 1 }))
    // 资源 store 的激活只为原业务消费者提供当前项；统一面板监听有重入门禁。
    if (tab.kind === 'browser') app.browserRuntime.select(id)
    else if (tab.kind === 'mcpApp') app.mcpApps.setMode(tab.key, 'fullscreen')
    else if (tab.kind === 'sideChat') app.sideChats.show(id)
    else if (tab.kind === 'subAgent') app.subAgents.open(tab)
    return true
  }
  function removeNow(ids: readonly string[], release = true) {
    const selected = new Set(ids),
      closing: PanelTab[] = []
    const prompt = store.getState().closePrompt
    if (prompt.some(id => selected.has(id))) store.setState({ closePrompt: prompt.filter(id => !selected.has(id)) })
    for (const [key, scope] of store.getState().scopes) {
      if (![...scope.side, ...scope.bottom].some((tab) => selected.has(tab.id))) continue
      const patch: Partial<PanelScopeState> = {}
      for (const surface of ['side', 'bottom'] as const) {
        const list = scope[surface],
          tabs = list.filter((tab) => !selected.has(tab.id)),
          activeKey = (surface + 'Active') as 'sideActive' | 'bottomActive'
        closing.push(...list.filter((tab) => selected.has(tab.id)))
        patch[surface] = tabs
        if (!tabs.some((tab) => tab.id === scope[activeKey])) {
          const index = list.findIndex((tab) => tab.id === scope[activeKey])
          patch[activeKey] = tabs[Math.min(Math.max(0, index), tabs.length - 1)]?.id ?? null
        }
        if (!tabs.length) {
          if (surface === 'side') {
            patch.open = false
            openScopes.delete(key)
          } else patch.bottomOpen = false
        }
      }
      writeScope(key, { ...scope, ...patch })
    }
    if (!current().side.length) store.setState({ fullView: false, mainViewActive: false })
    if (!release) return
    // 接替的标签上面已经选好。释放资源时各运行时会自己挑接替者（关掉当前网页后浏览器运行时把剩下的某个网页记为当前），
    // 经资源订阅回来不能再「展开并选中」它，否则会盖掉面板的选择，例如新标签页里打开审阅后又跳回网页标签。
    const reveal = suppressReveal
    suppressReveal = true
    try {
      for (const tab of closing) {
        if (tab.kind === 'browser') app.browserRuntime.closeTab(tab.id)
        else if (tab.kind === 'mcpApp') app.mcpApps.setMode(tab.key, 'inline')
        else if (tab.kind === 'sideChat') void app.sideChats.close(tab.id)
        else if (tab.kind === 'subAgent') {
          if (app.subAgents.store.getState().panel?.sessionId === tab.sessionId)
            app.subAgents.close()
          app.subAgents.forget(tab.sessionId)
        } else if ('registration' in tab) {
          try {
            tab.registration.feature.sidePanelTab?.dispose?.(featureTabValue(tab))
          } catch (error) {
            logger.warn('[react:panels] feature dispose failed', error)
          }
        }
      }
    } finally {
      suppressReveal = reveal
    }
  }
  function close(ids: readonly string[], confirmed = false) {
    const valid = ids.filter((id) => !!find(id))
    if (
      !confirmed &&
      !store.getState().skipSideChatConfirmation &&
      valid.some((id) => find(id)?.tab.kind === 'sideChat')
    ) {
      store.setState({ closePrompt: valid })
      return
    }
    for (const id of valid) {
      const f = find(id)!,
        item = serialize(f.tab)
      if (item) {
        const stack = closed.get(f.key) ?? []
        stack.push({
          tab: item,
          surface: f.surface,
          index: f.scope[f.surface].findIndex((tab) => tab.id === id),
          rightIds: f.scope[f.surface].slice(f.scope[f.surface].findIndex(tab => tab.id === id) + 1).map(tab => tab.id)
        })
        closed.set(f.key, stack.slice(-20))
      }
    }
    removeNow(valid)
    store.setState({ closePrompt: [] })
    const scope = current(),
      surface = store.getState().focusedSurface,
      id = scope[(surface + 'Active') as 'sideActive' | 'bottomActive']
    if (id && (surface === 'side' ? scope.open : scope.bottomOpen)) activate(id)
  }
  function restoreItem(
    key: string,
    item: unknown,
    surface: TabSurface,
    fromSnapshot = false
  ): PanelTab | undefined {
    if (!record(item)) return
    const ownerId = key.startsWith('chat:') ? key.slice(5) : key
    if (app.workbench && key.startsWith('chat:') && (item.kind === 'file' || item.kind === 'review')) {
      if (item.kind === 'review') return { id: genId('review:'), kind: 'review', ownerId }
      if (typeof item.path === 'string' && (!item.path || resolveFileReference(item.path).kind === 'local')) return { id: genId('file:'), kind: 'file', ownerId, path: item.path }
    }
    if (
      item.kind === 'browser' &&
      typeof item.url === 'string' &&
      isAllowedBrowserTabUrl(item.url)
    ) {
      const id =
        typeof item.id === 'string' &&
        /^browser:[0-9a-z]{1,16}$/.test(item.id) &&
        !app.browserRuntime.store.getState().tabs.has(item.id)
          ? item.id
          : genId('browser:')
      const browser = app.browserRuntime.openUserTab(ownerId, item.url, {
        id,
        fromSnapshot,
        title: typeof item.title === 'string' ? item.title.slice(0, 4096) : '',
        faviconUrl: typeof item.faviconUrl === 'string' ? item.faviconUrl : null,
        openedBy: item.openedBy === 'agent' ? 'agent' : 'user',
        userSiteOrigin:
          item.openedBy !== 'agent'
            ? normalizeSiteOrigin(item.userSiteOrigin) ?? undefined
            : undefined,
        keep: item.openedBy === 'agent' ? parseBrowserTabKeep(item.keep) : undefined,
        displayed: item.openedBy === 'agent' && item.displayed === true ? true : undefined
      })
      return browser ? { id: browser.id, kind: 'browser', ownerId } : undefined
    }
    if (
      item.kind === 'subAgent' &&
      typeof item.sessionId === 'string' &&
      item.sessionId.trim() &&
      key.startsWith('chat:')
    ) {
      const sessionId = item.sessionId.trim(),
        session = app.workspace.getSession(ownerId)
      return {
        id: 'sub-agent:' + sessionId,
        kind: 'subAgent',
        sessionId,
        parentId: ownerId,
        label: typeof item.label === 'string' && item.label.trim() ? item.label : sessionId,
        cwd: resolveSessionWorkspace(session, [...app.workspace.store.getState().projects]).cwd
      }
    }
    if (typeof item.kind === 'string' && item.kind.startsWith('feature:') && record(item.data)) {
      const registration = features.registry.store
          .getState()
          .registrations.find((r) => 'feature:' + r.feature.id === item.kind),
        spec = registration?.feature.sidePanelTab
      if (
        !registration ||
        !spec?.persist ||
        !spec.surfaces.includes(surface) ||
        restoredFeatureItems.get(item) === registration
      )
        return
      if (
        spec.singleton &&
        [
          ...(store.getState().scopes.get(key)?.side ?? []),
          ...(store.getState().scopes.get(key)?.bottom ?? [])
        ].some((tab) => tab.kind === item.kind)
      )
        return
      try {
        const data = spec.persist.restore(
          item.data,
          key.startsWith('chat:') ? { sessionId: ownerId } : undefined
        )
        restoredFeatureItems.set(item, registration)
        if (data !== null)
          return {
            id: genId('feature-tab:'),
            kind: item.kind as FeatureTab['kind'],
            data,
            registration
          }
      } catch (error) {
        logger.warn('[react:panels] feature restore failed', { kind: item.kind, error })
      }
    }
  }
  function restoreScope(key: string) {
    if (restored.has(key)) return
    restored.add(key)
    const original = raw.get(key)
    if (!store.getState().scopes.has(key))
      writeScope(key, { ...empty(), open: openScopes.has(key) })
    if (!original) return
    // 文件目录树与变更文件树默认均收起，仅显式记录为 true 时恢复展开。
    patchScope(key, {
      treeOpen: original.fileTreeOpen === true,
      reviewTreeOpen: original.reviewTreeOpen === true
    })
    suppressReveal = true
    try {
      for (const surface of ['side', 'bottom'] as const) {
        const list = surface === 'side' ? original : record(original.bottom) ? original.bottom : {},
          source = Array.isArray(list.tabs) ? list.tabs : []
        const tabs: PanelTab[] = []
        for (const item of source) {
          const tab = restoreItem(key, item, surface, true)
          if (tab && !tabs.some((t) => t.id === tab.id)) {
            add(key, tab, false, surface)
            tabs.push(tab)
          }
        }
        const selected =
          tabs[typeof list.activeIndex === 'number' ? list.activeIndex : 0] ?? tabs[0]
        if (selected) patchScope(key, { [surface + 'Active']: selected.id })
      }
    } finally {
      suppressReveal = false
    }
  }
  /**
   * 当前视图托管的会话：已安排页（选中的任务或运行）与声明了 `view.session` 的功能页。这类视图的主列显示自己的会话，
   * 右栏、子 agent 与作用于主列的快捷键都跟着它，首页的当前会话保持不变。首页与不托管会话的视图返回 undefined。
   */
  function hosted(): { session: string | null } | undefined {
    if (coreView === 'automations') return app.automations ? { session: shownSessionId(app.automations.store.getState()) } : undefined
    if (coreView !== 'chat') return undefined
    const view = features.store.getState().view
    const definition = view ? features.registry.store.getState().registrations.find((r) => 'feature:' + r.feature.id === view)?.feature.view : undefined
    return definition?.session ? { session: definition.session() } : undefined
  }
  /** 要打开的内容属于别的会话时切过去；托管会话的视图不切，否则会把首页换成那条会话并跳回首页，打开随之落空。 */
  function follow(ownerId: string) {
    if (!hosted()) app.chatNavigation.openSession(parent(ownerId))
  }
  function mainSessionId() {
    const view = hosted()
    return view ? view.session : app.workspace.store.getState().currentSessionId
  }
  function sync() {
    if (lifetime.disposed) return
    if (transferring) {
      dirty = true
      return
    }
    if (syncing) {
      dirty = true
      return
    }
    syncing = true
    try {
      do {
        dirty = false
        const registry = features.registry.store.getState().registrations,
          view = features.store.getState().view
        const feature = registry.find((r) => 'feature:' + r.feature.id === view && r.feature.view)
        const hosting = hosted(), id = hosting ? hosting.session : app.workspace.store.getState().currentSessionId
        if (id !== store.getState().mainSessionId) store.setState({ mainSessionId: id })
        // 托管会话的视图此刻没有会话、又声明了 `sidePanel` 时，右栏按功能页自己的来（作用域 `feature:<id>`），
        // 例如主动助理的建议还没有会话，卡片上的链接仍能在右栏浏览器打开；有会话时右栏跟着会话。
        const host = hosting && (hosting.session || !feature?.feature.view?.sidePanel) ? hosting : undefined
        const key = host ? (id ? chatScopeKey(id) : null) : coreView === 'chat' ? (feature?.feature.view?.sidePanel ? view : !view && id ? chatScopeKey(id) : null) : null
        if (key !== store.getState().scopeKey)
          store.setState({
            scopeKey: key,
            fullView: false,
            mainViewActive: false,
            dragging: null,
            dropSurface: null,
            autoCollapsed: false,
            closePrompt: []
          })
        const session = id ? app.workspace.getSession(id) : undefined
        // 等应用整体 ready 再恢复面板作用域，避免启动阶段在 phase='starting' 时提前挂载需要宿主会话的插件标签；
        // 归档会话只读预览也不恢复活跃面板标签，取消归档后再正常恢复。
        if (
          key &&
          app.workspace.store.getState().ready &&
          app.store.getState().phase === 'ready' &&
          !(key.startsWith('chat:') && session?.archived)
        )
          restoreScope(key)
        // 远程设备上的会话没有右栏与底栏：文件、Git、本轮改动、终端、浏览器都是本机的（lib/session-location.ts）
        const remote = onRemoteDevice(session)
        const local =
          !remote &&
          !!session &&
          !session.archived &&
          !!resolveSessionWorkspace(session, [...app.workspace.store.getState().projects]).cwd &&
          (!!host || (!view && coreView !== 'capabilities'))
        const available =
          active &&
          !remote &&
          !!key &&
          (!!host || feature?.feature.view?.sidePanel !== 'browser' ||
            [...app.browserRuntime.store.getState().tabs.values()].some(
              (tab) => scopeFor(tab.sessionId) === key
            )) &&
          !(!host && feature?.feature.view?.sidePanelVisible && !feature.feature.view.sidePanelVisible())
        if (available !== store.getState().available || local !== store.getState().bottomAvailable)
          store.setState({ available, bottomAvailable: local })
        for (const tab of app.browserRuntime.store.getState().tabs.values()) {
          const opener = tab.openerId ? find(tab.openerId) : undefined
          add(scopeFor(tab.sessionId), { id: tab.id, kind: 'browser', ownerId: tab.sessionId }, false, opener?.surface ?? 'side', opener?.tab.id)
        }
        for (const entry of app.mcpApps.store.getState().entries.values())
          if (entry.mode === 'fullscreen' && entry.phase !== 'failed')
            add(scopeFor(entry.sessionId), {
              id: 'mcp:' + entry.instanceId,
              kind: 'mcpApp',
              key: entry.key,
              ownerId: entry.sessionId
            })
        for (const tab of app.sideChats.store.getState().tabs.values())
          add(chatScopeKey(tab.sourceId), { id: tab.id, kind: 'sideChat', sourceId: tab.sourceId })
        const sub = app.subAgents.store.getState().panel
        if (sub)
          add(chatScopeKey(sub.parentId), {
            id: 'sub-agent:' + sub.sessionId,
            kind: 'subAgent',
            parentId: sub.parentId,
            sessionId: sub.sessionId,
            label: sub.label,
            cwd: sub.cwd
          })
        const stale: string[] = []
        for (const [scopeKey, scope] of store.getState().scopes)
          for (const tab of [...scope.side, ...scope.bottom]) {
            const wantedKey =
              tab.kind === 'browser'
                ? app.browserRuntime.store.getState().tabs.get(tab.id)?.sessionId
                : tab.kind === 'mcpApp'
                  ? app.mcpApps.store.getState().entries.get(tab.key)?.sessionId
                  : tab.kind === 'sideChat'
                    ? app.sideChats.store.getState().tabs.get(tab.id)?.sourceId
                    : undefined
            if (wantedKey && scopeFor(wantedKey) !== scopeKey) {
              removeNow([tab.id], false)
              add(scopeFor(wantedKey), tab)
              continue
            }
            if (
              (tab.kind === 'browser' && !app.browserRuntime.store.getState().tabs.has(tab.id)) ||
              (tab.kind === 'sideChat' && !app.sideChats.store.getState().tabs.has(tab.id)) ||
              (tab.kind === 'mcpApp' &&
                app.mcpApps.store.getState().entries.get(tab.key)?.mode !== 'fullscreen')
            )
              stale.push(tab.id)
            if ('registration' in tab && !registry.includes(tab.registration)) stale.push(tab.id)
          }
        // 插件撤销由插件回收资源；核心只去掉标签，不调用已撤销定义的 dispose。
        if (stale.length) removeNow(stale, false)
        if (!host && feature?.feature.view?.sidePanel === 'tab' && key && !initializedFeatures.has(key)) {
          initializedFeatures.add(key)
          if (!raw.has(key)) openFeature(feature.feature.id)
        }
      } while (dirty && !lifetime.disposed)
    } finally {
      syncing = false
    }
    schedulePersist()
  }
  lifetime.add(
    app.attachPanelTransfer((oldId, newId) => {
      transferring = true
      return (completed) => {
        try {
          if (!completed || lifetime.disposed) return
          const oldKey = chatScopeKey(oldId),
            newKey = chatScopeKey(newId),
            previous = store.getState().scopes.get(oldKey)
          if (!previous) return
          const scopes = new Map(store.getState().scopes),
            target = scopes.get(newKey) ?? empty()
          const migrateTab = (tab: PanelTab): PanelTab => {
            if ((tab.kind === 'file' || tab.kind === 'review') && tab.ownerId === oldId)
              return { ...tab, ownerId: newId }
            if ('registration' in tab && tab.registration.feature.sidePanelTab?.transferSession) {
              try {
                const next = tab.registration.feature.sidePanelTab.transferSession(
                  tab.data,
                  oldId,
                  newId
                )
                if (next !== tab.data) return { ...tab, data: next }
              } catch (error) {
                logger.warn('[react:panels] feature transfer failed', { kind: tab.kind, error })
              }
            }
            return tab
          }
          const migrate = (surface: TabSurface) => [
            ...previous[surface].map(migrateTab),
            ...target[surface].filter(
              (tab) => ![...previous.side, ...previous.bottom].some((old) => old.id === tab.id)
            )
          ]
          scopes.set(newKey, { ...previous, side: migrate('side'), bottom: migrate('bottom') })
          scopes.delete(oldKey)
          store.setState({ scopes })
          if (openScopes.delete(oldKey)) openScopes.add(newKey)
          // 未迁移的原版标签快照也随主会话接替，不能留在即将归档的旧作用域。
          const snapshot = raw.get(oldKey)
          if (snapshot) {
            raw.set(newKey, snapshot)
            raw.delete(oldKey)
          }
          restored.add(newKey)
          // 接替提交与当前会话定位之间可能还有同步通知；旧作用域保持已消费，避免重建空快照。
          restored.add(oldKey)
        } finally {
          transferring = false
          sync()
        }
      }
    })
  )
  function revealResource(id: string | undefined) {
    if (!id || suppressReveal || syncing) return
    const f = find(id)
    if (!f) return
    // 后台 Agent 开页只登记；完整视图正看主会话时不能抢走输入焦点。
    if (
      f.key === store.getState().scopeKey &&
      !(store.getState().fullView && store.getState().mainViewActive)
    )
      activate(id)
    else patchScope(f.key, { [f.surface + 'Active']: id, open: true })
  }
  /**
   * agent 开新页只让侧栏跟上当前标签，不展开、不改焦点。
   * 侧栏收着时，用户之后展开看到的就是 agent 刚开的那个；侧栏已由用户展开时，标签切过去，
   * 焦点留在用户当前所在的位置（不走 activate：它会把焦点交给右栏、把用户从主视图切走）。
   */
  function followResource(id: string) {
    if (suppressReveal || syncing) return
    const f = find(id)
    if (!f || f.scope[(f.surface + 'Active') as 'sideActive' | 'bottomActive'] === id) return
    patchScope(f.key, { [f.surface + 'Active']: id })
  }
  lifetime.add(
    app.browserRuntime.store.subscribe((state, before) => {
      if (
        state.tabs === before.tabs &&
        state.active === before.active &&
        state.panels === before.panels
      )
        return
      sync()
      for (const [ownerId, id] of state.active) {
        // agent 新开的页（这次更新才出现、带着本轮的 turnId，含 agent 标签里弹出的新页）只跟上当前标签。
        // 用户自己开的标签、点画中画画面选中已有标签，仍按原样展开并聚焦。
        const agentOpened = !before.tabs.has(id) && !!state.tabs.get(id)?.turnId
        if (
          state.panels.has(ownerId) &&
          (before.active.get(ownerId) !== id || !before.panels.has(ownerId))
        )
          agentOpened ? followResource(id) : revealResource(id)
        // 面板收着时，当前标签的任何变化都只跟上、不展开：不分 agent 新开的页还是用户的操作（例如关掉当前标签后切到剩下的那个）。
        // 有意比上面的注释宽：右栏记住当前标签，下次展开时显示的就是它。
        else if (!state.panels.has(ownerId) && before.active.get(ownerId) !== id) followResource(id)
      }
    })
  )
  // 用户点画中画转到被控标签（browser.ts 的 revealTab）：浏览器的面板标记可能早就开着（顶栏收起右栏不清它），
  // 上面的订阅看不出这次点击，由这里展开到那个标签。标记刚从关变开时上面已经展开过，右栏正显示它就不再重复。
  lifetime.add(
    app.browserRuntime.onRevealRequest((id) => {
      const f = find(id)
      const showing =
        !!f &&
        f.key === store.getState().scopeKey &&
        (f.surface === 'side'
          ? f.scope.open && f.scope.sideActive
          : f.scope.bottomOpen && f.scope.bottomActive) === id
      if (!showing) revealResource(id)
    })
  )
  // agent 要求收起标签（browser_show 的 visible: false，照 Codex）：只有这个标签正显示在它的面板里（面板开着、当前标签是它）
  // 才收起那一侧；显示着别的标签或面板本来收着，什么都不变。按面板自己的状态判断，不看用户此刻停在哪个对话：
  // 用户回到那个对话时，看到的也是 agent 要求的收起。收起与用户手动收起相同，清掉自动收起的记号，窗口变宽时不会自己再展开。
  lifetime.add(
    app.browserRuntime.onHideRequest((id) => {
      const f = find(id)
      if (!f) return
      if (f.surface === 'side') {
        if (!f.scope.open || f.scope.sideActive !== id) return
        patchScope(f.key, { open: false })
        openScopes.delete(f.key)
        if (f.key === store.getState().scopeKey)
          store.setState({ fullView: false, mainViewActive: false, autoCollapsed: false })
      } else if (f.scope.bottomOpen && f.scope.bottomActive === id) patchScope(f.key, { bottomOpen: false })
    })
  )
  lifetime.add(
    app.mcpApps.store.subscribe((state, before) => {
      if (state.entries === before.entries && state.panels === before.panels) return
      sync()
      for (const [owner, key] of state.panels)
        if (before.panels.get(owner) !== key)
          revealResource(
            [...state.entries.values()].find((e) => e.key === key)
              ? 'mcp:' + state.entries.get(key)!.instanceId
              : undefined
          )
    })
  )
  lifetime.add(
    app.sideChats.store.subscribe((state, before) => {
      if (state.tabs === before.tabs && state.scopes === before.scopes) return
      sync()
      for (const [owner, scope] of state.scopes)
        if (
          scope.open &&
          (before.scopes.get(owner)?.activeId !== scope.activeId || !before.scopes.get(owner)?.open)
        )
          revealResource(scope.activeId ?? undefined)
    })
  )
  lifetime.add(
    app.subAgents.store.subscribe((state, before) => {
      if (state.panel !== before.panel) {
        sync()
        if (state.panel?.sessionId !== before.panel?.sessionId && state.panel)
          revealResource('sub-agent:' + state.panel.sessionId)
      }
    })
  )
  lifetime.add(
    app.store.subscribe((state, before) => {
      if (state.phase !== before.phase) sync()
    })
  )
  lifetime.add(
    app.workspace.store.subscribe((state, before) => {
      const id = mainSessionId()
      const archivedChanged =
        !!id && before.sessions.get(id)?.archived !== state.sessions.get(id)?.archived
      if (
        state.currentSessionId !== before.currentSessionId ||
        state.projects !== before.projects ||
        state.ready !== before.ready ||
        archivedChanged
      )
        sync()
    })
  )
  lifetime.add(features.store.subscribe(sync))
  lifetime.add(
    features.registry.store.subscribe((state, before) => {
      for (const r of before.registrations)
        if (!state.registrations.includes(r)) {
          const kind = 'feature:' + r.feature.id
          for (const value of raw.values()) {
            if (Array.isArray(value.tabs))
              value.tabs = value.tabs.filter((tab) => !record(tab) || tab.kind !== kind)
            if (record(value.bottom) && Array.isArray(value.bottom.tabs))
              value.bottom.tabs = value.bottom.tabs.filter(
                (tab) => !record(tab) || tab.kind !== kind
              )
          }
          for (const [key, scope] of store.getState().scopes)
            if (key === kind) {
              for (const tab of [...scope.side, ...scope.bottom])
                if (tab.kind === 'browser') app.browserRuntime.closeTab(tab.id)
              raw.delete(key)
              restored.delete(key)
              const scopes = new Map(store.getState().scopes)
              scopes.delete(key)
              store.setState({ scopes })
              openScopes.delete(key)
            }
        }
      sync()
      // 客户端插件可能晚于首个聊天目录注册；只补恢复它自己的快照，不重建已恢复的浏览器。
      for (const [key, original] of raw)
        if (restored.has(key)) {
          for (const surface of ['side', 'bottom'] as const) {
            const list =
              surface === 'side' ? original : record(original.bottom) ? original.bottom : {}
            for (const item of Array.isArray(list.tabs) ? list.tabs : []) {
              if (
                !record(item) ||
                typeof item.kind !== 'string' ||
                !item.kind.startsWith('feature:')
              )
                continue
              const tab = restoreItem(key, item, surface, true)
              if (tab) add(key, tab, false, surface)
            }
          }
        }
    })
  )
  function browserOnly() {
    // 托管会话的视图有会话时右栏属于那个会话，不受页面 `sidePanel` 限制（与 sync 中 host 的判断一致）。
    if (hosted()?.session) return false
    const view = features.store.getState().view
    return (
      !!view &&
      features.registry.store
        .getState()
        .registrations.some(
          (r) => 'feature:' + r.feature.id === view && r.feature.view?.sidePanel === 'browser'
        )
    )
  }
  function openFeature(id: string, surface?: TabSurface, data?: unknown) {
    const key = store.getState().scopeKey,
      registration = features.registry.store
        .getState()
        .registrations.find((r) => r.feature.id === id),
      spec = registration?.feature.sidePanelTab
    const target = surface ?? spec?.surfaces[0]
    if (
      !key ||
      !registration ||
      !spec ||
      !target ||
      !spec.surfaces.includes(target) ||
      browserOnly() ||
      !store.getState().available ||
      (target === 'bottom' && !store.getState().bottomAvailable)
    )
      return false
    try {
      if (data === undefined && !spec.create.available()) return false
      const found = [...current().side, ...current().bottom].find(
        (tab) => tab.kind === 'feature:' + id
      )
      if (spec.singleton && found) return activate(found.id)
      add(
        key,
        {
          id: genId('feature-tab:'),
          kind: `feature:${id}`,
          data: data === undefined ? spec.create.data() : data,
          registration
        },
        true,
        target
      )
      return true
    } catch (error) {
      logger.error('[react:panels] feature create failed', { id, error })
      return false
    }
  }
  function openBrowser(surface: TabSurface = 'side', after?: string, url = BROWSER_BLANK_URL) {
    const key = store.getState().scopeKey
    if (
      !key ||
      (!store.getState().available && !(active && browserOnly())) ||
      (surface === 'bottom' && !store.getState().bottomAvailable)
    )
      return false
    suppressReveal = true
    try {
      const tab = app.browserRuntime.openUserTab(key.startsWith('chat:') ? key.slice(5) : key, url)
      if (!tab) return false
      // 资源订阅会同步登记默认位置，统一在此校正指定插入点。
      removeNow([tab.id], false)
      add(key, { id: tab.id, kind: 'browser', ownerId: tab.sessionId }, false, surface, after)
      activate(tab.id)
      return true
    } finally {
      suppressReveal = false
    }
  }
  function openFile(path = '', ownerId = mainSessionId() ?? '', preview = false, line?: number) {
    if (path && resolveFileReference(path).kind !== 'local') return false
    if (!app.workbench || !ownerId || lifetime.disposed || browserOnly() || !app.workspace.getSession(ownerId) || app.workspace.getSession(ownerId)?.archived) return false
    const key = scopeFor(ownerId)
    if (key !== store.getState().scopeKey) follow(ownerId)
    if (key !== store.getState().scopeKey) return false
    const scope = store.getState().scopes.get(key) ?? empty()
    // 链接共用一个预览槽；文件树/菜单入口把槽固定，关闭后的读取由内容控制器作废。
    const same = scope.side.find(t => t.kind === 'file' && (t.path === path || isPathWithin(t.path, path) && isPathWithin(path, t.path)))
    if (same?.kind === 'file') path = same.path
    const slot = same ?? scope.side.find(t => t.kind === 'file' && (preview ? t.preview : t.path === ''))
    const id = slot?.id ?? genId('file:')
    const tab: PanelTab = { id, kind: 'file', ownerId, path, preview: same && same.kind === 'file' ? preview && same.preview : preview, line, revealSeq: (slot?.kind === 'file' ? slot.revealSeq ?? 0 : 0) + 1 }
    if (slot) patchScope(key, { side: scope.side.map(t => t.id === id ? tab : t) })
    else add(key, tab)
    // 仅在主动打开空「打开文件」浏览标签时自动展开文件树；打开具体文件（视频/图片/文档/源码）保持目录树收起。
    if (!path) patchScope(key, { treeOpen: true })
    activate(id)
    return true
  }
  function updateFile(id: string, path: string, line?: number) {
    const f = find(id)
    if (!f || f.tab.kind !== 'file' || !path.trim()) return
    const currentTab = f.tab
    const same = f.scope[f.surface].find(t => t.kind === 'file' && (t.path === path || isPathWithin(t.path, path) && isPathWithin(path, t.path)) && t.id !== id)
    if (same && same.kind === 'file') {
      if (line !== undefined) {
        patchScope(f.key, { [f.surface]: f.scope[f.surface].map(t => t.id === same.id ? { ...same, line, revealSeq: (same.revealSeq ?? 0) + 1 } : t) })
      }
      activate(same.id)
      return
    }
    patchScope(f.key, { [f.surface]: f.scope[f.surface].map(t => t.id === id ? { ...currentTab, path, preview: undefined, line, revealSeq: line !== undefined ? (currentTab.revealSeq ?? 0) + 1 : currentTab.revealSeq } : t) })
  }
  function openReview(ownerId = mainSessionId() ?? '', turnId?: string, path?: string) {
    if (!app.workbench || !ownerId || browserOnly() || lifetime.disposed || app.workspace.getSession(ownerId)?.archived) return false
    const key = scopeFor(ownerId)
    if (key !== store.getState().scopeKey) follow(ownerId)
    if (key !== store.getState().scopeKey) return false
    // 审阅标签每个作用域只有一个；被移到底部面板后仍原地复用，不在右栏再开一个
    const scope = store.getState().scopes.get(key) ?? empty(),
      surface: TabSurface = scope.bottom.some(t => t.kind === 'review') ? 'bottom' : 'side',
      old = scope[surface].find(t => t.kind === 'review')
    const tab: PanelTab = { id: old?.id ?? genId('review:'), kind: 'review', ownerId, turnId, path, revealSeq: (old?.kind === 'review' ? old.revealSeq ?? 0 : 0) + 1 }
    if (old) patchScope(key, { [surface]: scope[surface].map(t => t.id === tab.id ? tab : t) })
    else add(key, tab)
    activate(tab.id)
    return true
  }
  lifetime.add(app.content.attachWorkspace({ file: (path, id, line) => openFile(path, id, true, line), review: (summary, index) => openReview(summary.sessionId, summary.turnId, summary.files[index]?.path), browser: (url, ownerId) => { if (ownerId && app.workspace.getSession(ownerId)?.archived) return false; if (ownerId) follow(ownerId); return openBrowser('side', undefined, url) } }))
  // 浏览器、文件、审阅可在右栏与底部面板间移动；
  // 功能标签按声明的落点，进底部面板都要求它可用
  function canMove(id: string, surface: TabSurface) {
    const f = find(id)
    return (
      !!f &&
      (f.surface === surface ||
        f.tab.kind === 'browser' || f.tab.kind === 'file' || f.tab.kind === 'review' ||
        ('registration' in f.tab &&
          !!f.tab.registration.feature.sidePanelTab?.surfaces.includes(surface))) &&
      (surface !== 'bottom' || store.getState().bottomAvailable)
    )
  }
  function move(id: string, target: WorkspacePane | TabSurface, before?: string) {
    const f = find(id),
      surface = target === 'left' || target === 'right' ? 'side' : target
    if (!f || f.key !== store.getState().scopeKey || !canMove(id, surface)) return false
    if (before === id && f.surface === surface) return true
    const scope = { ...f.scope },
      source = scope[f.surface].filter((tab) => tab.id !== id)
    scope[f.surface] = source
    if (scope[(f.surface + 'Active') as 'sideActive' | 'bottomActive'] === id)
      scope[(f.surface + 'Active') as 'sideActive' | 'bottomActive'] = source[0]?.id ?? null
    const tabs = [...scope[surface]],
      index = before ? tabs.findIndex((tab) => tab.id === before) : -1
    tabs.splice(index >= 0 ? index : tabs.length, 0, f.tab)
    scope[surface] = tabs
    if (!scope.side.length) {
      scope.open = false
      openScopes.delete(f.key)
    }
    if (!scope.bottom.length) scope.bottomOpen = false
    writeScope(f.key, scope)
    if (target === 'left' || target === 'right') {
      store.setState({ contentSide: target, fullView: false, mainViewActive: false })
      preferences?.writeContentSide(target)
    }
    activate(id)
    return true
  }
  function toggleSide() {
    if (!store.getState().available) return
    const key = store.getState().scopeKey!,
      scope = current()
    if (scope.open) {
      patchScope(key, { open: false })
      openScopes.delete(key)
      store.setState({ fullView: false, mainViewActive: false, autoCollapsed: false })
    } else if (!scope.side.length) openBrowser()
    else {
      patchScope(key, { open: true })
      openScopes.add(key)
      store.setState({ autoCollapsed: false })
    }
  }
  function toggleBottom() {
    if (!store.getState().available || !store.getState().bottomAvailable) return
    const key = store.getState().scopeKey!,
      scope = current()
    if (scope.bottom.length) patchScope(key, { bottomOpen: !scope.bottomOpen })
    else {
      // 只认首选落点是底部的功能，与面板控件里底部开关的显示条件一致
      const spec = features.registry.store
        .getState()
        .registrations.find(
          (r) =>
            r.feature.sidePanelTab?.surfaces[0] === 'bottom' &&
            r.feature.sidePanelTab.create.available()
        )
      if (spec) openFeature(spec.feature.id, 'bottom')
    }
  }
  if (app.automations) lifetime.add(app.automations.store.subscribe(sync))
  sync()
  return {
    store,
    current,
    find,
    activate,
    close,
    move,
    canMove,
    openBrowser,
    mainSessionId,
    /** 当前视图托管着会话（见 `hosted`）：主列的快捷键与右栏照常可用，作用在托管的会话上。 */
    hosting: () => !!hosted(),
    setCoreView(view: typeof coreView) { if (view !== coreView) { coreView = view; sync() } },
    /** 新标签工具复用原位置；打开失败保留空白页，已有单例只激活，不搬动或销毁它。 */
    replaceBlank(id: string, run: () => unknown) {
      const source = find(id)
      if (!source || source.key !== store.getState().scopeKey || app.browserRuntime.store.getState().tabs.get(id)?.url !== BROWSER_BLANK_URL) return
      const before = new Set([...current().side, ...current().bottom].map(tab => tab.id))
      run()
      const scope = current(), activeId = scope[(source.surface + 'Active') as 'sideActive' | 'bottomActive']
      const target = activeId && activeId !== id ? find(activeId) : [...scope.side, ...scope.bottom].map(tab => find(tab.id)).find(value => value && !before.has(value.tab.id))
      if (!target || target.tab.id === id) return
      if (!before.has(target.tab.id)) move(target.tab.id, source.surface, id)
      removeNow([id], true)
    },
    openFeature,
    toggleSide,
    toggleBottom,
    browserOnly,
    setVisible(visible: boolean) {
      if (active !== visible) {
        active = visible
        sync()
      }
    },
    focusSurface(surface: TabSurface) {
      if (store.getState().focusedSurface !== surface) store.setState({ focusedSurface: surface })
    },
    /** 拖动右栏手柄时的开合：与用户手动开合一样，清掉自动收起的记号；不新建标签。 */
    setSideOpen(open: boolean) {
      const key = store.getState().scopeKey
      if (!store.getState().available || !key || current().open === open) return
      if (open) {
        patchScope(key, { open: true })
        openScopes.add(key)
        store.setState({ autoCollapsed: false })
      } else {
        patchScope(key, { open: false })
        openScopes.delete(key)
        store.setState({ fullView: false, mainViewActive: false, autoCollapsed: false })
      }
    },
    /** 拖动右栏手柄时进出完整视图（照 Codex 拖过最宽吸附成全宽）。 */
    setFullView(fullView: boolean) {
      if (!store.getState().available || !current().open || store.getState().fullView === fullView) return
      store.setState({ fullView, mainViewActive: false })
    },
    setResizing(resizing: boolean) {
      if (store.getState().resizing !== resizing) store.setState({ resizing })
    },
    toggleFullView() {
      if (!store.getState().available) return
      if (!current().open) {
        toggleSide()
        if (!current().open) return
      }
      store.setState((s) => ({ fullView: !s.fullView, mainViewActive: false }))
    },
    showMainView() {
      if (store.getState().fullView) store.setState({ mainViewActive: true })
    },
    swap() {
      const side = oppositeSide(store.getState().contentSide)
      store.setState({ contentSide: side })
      preferences?.writeContentSide(side)
    },
    setRatio(ratio: number, persist = true) {
      const value = clampRatio(ratio)
      pendingRatio = null
      store.setState({ ratio: value })
      if (persist) preferences?.writeRatio(value)
    },
    setSize(width: number, height: number, left = 0, top = 0) {
      const s = store.getState()
      if (pendingRatio && width > 0) {
        const { legacy } = pendingRatio
        pendingRatio = null
        const migrated = Number.isFinite(legacy)
          ? changePanelRatioFromWidth(legacyChangePanelWidth(legacy, width), width)
          : undefined
        // Codex 按窗口内容高算默认宽度；我们的窗口内容就是整个页面，取页面高度。
        const ratio =
          migrated ?? changePanelRatioFromWidth(defaultChangePanelWidth(width, window.innerHeight), width)
        store.setState({ ratio })
        if (migrated !== undefined) preferences?.writeRatio(migrated)
      }
      if (width !== s.width || height !== s.height || left !== s.left || top !== s.top)
        store.setState({ width, height, left, top })
    },
    setDockHeight(dockHeight: number) {
      if (Number.isFinite(dockHeight) && dockHeight !== store.getState().dockHeight)
        store.setState({ dockHeight })
    },
    setAutoCollapsed(open: boolean, autoCollapsed: boolean) {
      const key = store.getState().scopeKey
      if (key && (current().open !== open || store.getState().autoCollapsed !== autoCollapsed)) {
        patchScope(key, { open })
        store.setState({ autoCollapsed })
      }
    },
    beginDrag(id: string) {
      const f = find(id)
      if (f && f.key === store.getState().scopeKey) {
        store.setState({ dragging: { id, scopeKey: f.key, surface: f.surface } })
        app.browserRuntime.blockInteraction(true)
      }
    },
    dropTarget(surface: TabSurface | null) {
      if (store.getState().dropSurface !== surface) store.setState({ dropSurface: surface })
    },
    endDrag() {
      store.setState({ dragging: null, dropSurface: null })
      app.browserRuntime.blockInteraction(false)
    },
    cancelClose() {
      store.setState({ closePrompt: [] })
    },
    confirmClose(skip: boolean) {
      if (skip) {
        store.setState({ skipSideChatConfirmation: true })
        preferences?.writeSkipSideChatConfirmation(true)
      }
      close(store.getState().closePrompt, true)
    },
    adjacent(offset: -1 | 1, surface = store.getState().focusedSurface) {
      const scope = current(),
        tabs = scope[surface],
        id = scope[(surface + 'Active') as 'sideActive' | 'bottomActive']
      if (surface === 'side' && store.getState().fullView) {
        const next = adjacentFullViewItem(
          tabs.map((t) => t.id),
          id,
          store.getState().mainViewActive,
          offset
        )
        if (next.kind === 'main') store.setState({ mainViewActive: true })
        else activate(next.id)
      } else if (tabs.length)
        activate(
          tabs[
            (Math.max(
              0,
              tabs.findIndex((t) => t.id === id)
            ) +
              offset +
              tabs.length) %
              tabs.length
          ].id
        )
    },
    reopen() {
      const key = store.getState().scopeKey
      if (!key) return false
      const item = closed.get(key)?.pop()
      if (!item) return false
      suppressReveal = true
      let tab: PanelTab | undefined
      try {
        tab = restoreItem(key, item.tab, item.surface)
        if (tab) {
          removeNow([tab.id], false)
          add(key, tab, false, item.surface)
          // 成组关闭后数组已经缩短，先找仍在场的右邻居；直接用旧下标会把后重开的标签插错位置。
          const before = item.rightIds.find(id => current()[item.surface].some(tab => tab.id === id)) ?? current()[item.surface][item.index]?.id
          move(tab.id, item.surface, before)
          activate(tab.id)
        }
      } finally {
        suppressReveal = false
      }
      return !!tab
    },
    updateFeature<D>(featureId: string, tabId: string, update: (data: D) => D) {
      const f = find(tabId)
      if (
        !f ||
        f.tab.kind !== 'feature:' + featureId ||
        !('registration' in f.tab) ||
        !features.registry.store.getState().registrations.includes(f.tab.registration)
      )
        return
      try {
        const tab = { ...f.tab, data: update(f.tab.data as D) }
        patchScope(f.key, {
          [f.surface]: f.scope[f.surface].map((t) => (t.id === tabId ? tab : t))
        })
      } catch (error) {
        logger.warn('[react:panels] feature update failed', { featureId, tabId, error })
      }
    },
    openFile, updateFile, openReview,
    pinFile(id: string) { const f = find(id); if (f?.tab.kind === 'file') patchScope(f.key, { [f.surface]: f.scope[f.surface].map(t => t.id === id ? { ...f.tab, preview: undefined } : t) }) },
    toggleTree(key = store.getState().scopeKey) { if (key) patchScope(key, { treeOpen: !(store.getState().scopes.get(key)?.treeOpen ?? false) }) },
    toggleReviewTree(key = store.getState().scopeKey) { if (key) patchScope(key, { reviewTreeOpen: !(store.getState().scopes.get(key)?.reviewTreeOpen ?? false) }) },
    reviewState(key: string) { return raw.get(key)?.review },
    setReviewState(key: string, review: unknown) { raw.set(key, { ...(raw.get(key) ?? {}), review }); schedulePersist() },
    persist,
    dispose() {
      if (lifetime.disposed) return
      persist()
      lifetime.dispose()
      app.browserRuntime.blockInteraction(false)
      store.setState({
        scopes: new Map(),
        closePrompt: [],
        dragging: null,
        dropSurface: null,
        available: false
      })
    }
  }
}
export type ReactPanels = ReturnType<typeof createPanels>
