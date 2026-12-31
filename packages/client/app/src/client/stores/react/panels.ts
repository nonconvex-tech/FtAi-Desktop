import { onRemoteDevice } from '@/lib/session-location'
import { createStore } from 'zustand/vanilla'
import type { PanelPreferencesService } from '@/services/panel-preferences.service'
import { featureKey } from '@/lib/feature-ids'
import type { ReviewSelection } from '@/lib/change-scope'
import { createLifetime } from '@/lib/lifetime'
import { genId } from '@/lib/utils'
import { logger } from '@/lib/logger'
import { resolveFileReference } from '@/lib/local-file-reference'
import { resolveSessionWorkspace, isPathWithin, remapWorktreeCwd } from '@/lib/workspace'
import { chatScopeKey, isChatScope, ownerOfScope } from '../side-panel-scope'
import { adjacentFullViewItem } from '@/lib/workspace-layout'
import { supportsSidePanel } from '@/lib/panel-tabs'
import {
  changePanelRatioFromWidth,
  defaultChangePanelWidth
} from '@/lib/app-layout'
import { BROWSER_BLANK_URL } from '@shared/browser/browser-navigation'
import type { TabShortcut } from '@shared/tab-shortcuts'
import type { ReactApplication } from './application'
import { shownSessionId } from './automations'
import type { FeatureHost } from './feature-host'
import type { ReactNavigation } from './navigation'
import { createPanelClosing, sameFile } from './panel-closing'
import { createPanelKinds } from './panel-kinds'
import { createPanelSnapshots } from './panel-snapshots'
import { createPanelSplit } from './panel-split'
import { emptyScope, panelView, type PanelScopes, type PanelScopeState, type PanelTab } from './panel-state'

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
 * 每种标签与资源的关系在 panel-kinds，本机快照在 panel-snapshots，关闭前的询问在 panel-closing。
 */
export function createPanels(
  app: ReactApplication,
  features: FeatureHost,
  navigation: ReactNavigation,
  preferences?: PanelPreferencesService
) {
  const lifetime = createLifetime((error) => logger.error('[react:panels] cleanup failed', error))
  const saved = preferences?.read()
  // 右栏比例要等第一次量到工作区尺寸才定得下来（照 Codex 挂载时按当时的宽度算一次）：
  // 存过新含义的比例直接用；只存过旧版「占工作区的比例」时换成同样的像素宽度再转成新比例并写回；
  // 都没有时按默认宽度算，这次运行里固定下来、不写偏好，拖过才写。
  const savedPanelRatio = saved?.panelRatio ?? Number.NaN
  let pendingRatio: { legacy: number } | null = Number.isFinite(savedPanelRatio)
    ? null
    : { legacy: saved?.ratio ?? Number.NaN }
  const store = createStore(() => ({
    scopes: new Map() as PanelScopes,
    scopeKey: null as string | null,
    /** 主列正在显示的会话，见 `mainSessionId()`；放进状态是为了让界面能订阅它的变化。 */
    mainSessionId: null as string | null,
    available: false,
    /** 本地文件、审阅和终端需要可用的本机会话目录，与右栏是否展开无关。 */
    localAvailable: false,
    ratio: clampRatio(savedPanelRatio),
    /** 完整视图里正在看标签还是主列；null 是两者并排。 */
    fullView: null as 'tabs' | 'main' | null,
    dragging: null as { id: string; scopeKey: string } | null,
    focusRevision: 0,
    width: 0,
    height: 0,
    left: 0,
    top: 0,
    /** 正在拖右栏手柄：拖动中右栏收起或进完整视图时手柄也要留着，才能拖回来（照 Codex）。 */
    resizing: false
  }))
  const split = createPanelSplit(store, app.browserRuntime.syncGeometry)
  const kinds = createPanelKinds(app, features),
    { scopeFor } = kinds
  const snapshots = createPanelSnapshots(kinds, saved, preferences, {
    scopes: () => store.getState().scopes,
    add: (key, tab) => add(key, tab),
    patch: patchScope
  })
  const closing = createPanelClosing(
    kinds,
    app.workbench?.files,
    { skip: saved?.skipSideChatConfirmation ?? false, remember: () => preferences?.writeSkipSideChatConfirmation(true) },
    {
      scopes: () => store.getState().scopes,
      find,
      remove,
      show(id) {
        if (find(id)?.key === store.getState().scopeKey) activate(id)
      },
      disposed: () => lifetime.disposed
    }
  )
  const initializedFeatures = new Set<string>()
  let syncing = false,
    dirty = false,
    suppressReveal = false,
    persistQueued = false,
    /** 大于 0 时先不与资源同步：会话正在接替，或一批资源正在释放。 */
    paused = 0,
    /** 关掉当前标签后刚接替它的标签，见 `takeSuccession`。 */
    successor: string | null = null
  /** 屏蔽「展开并选中」：期间由资源订阅回来的登记不改面板选择；嵌套时恢复进入前的值。 */
  function withRevealSuppressed<T>(fn: () => T): T {
    const previous = suppressReveal
    suppressReveal = true
    try {
      return fn()
    } finally {
      suppressReveal = previous
    }
  }
  function scopeAt(key: string): PanelScopeState {
    return store.getState().scopes.get(key) ?? { ...emptyScope(), open: snapshots.wasOpen(key) }
  }
  const current = () => {
    const key = store.getState().scopeKey
    return key ? scopeAt(key) : emptyScope()
  }
  const view = () => panelView(store.getState())
  function find(id: string) {
    for (const [key, scope] of store.getState().scopes) {
      const tab = scope.side.find((tab) => tab.id === id)
      if (tab) return { key, scope, tab }
    }
    return undefined
  }
  function patchScope(key: string, patch: Partial<PanelScopeState>) {
    if (lifetime.disposed) return
    store.setState({ scopes: new Map(store.getState().scopes).set(key, { ...scopeAt(key), ...patch }) })
    schedulePersist()
  }
  /** 用户或 agent 开合右栏：窗口变宽不再替它决定；收起当前的右栏时退出完整视图。 */
  function setOpen(key: string, open: boolean, sideActive = scopeAt(key).sideActive) {
    patchScope(key, { open, sideActive, autoCollapsed: false })
    if (!open && key === store.getState().scopeKey) store.setState({ fullView: null })
  }
  function schedulePersist() {
    if (persistQueued || !preferences || lifetime.disposed) return
    persistQueued = true
    queueMicrotask(() => {
      persistQueued = false
      if (!lifetime.disposed) snapshots.write()
    })
  }
  /** 把标签放进作用域；已经在里面的只更新内容，在别的作用域里的搬过来，正开着看的搬过来仍然看它。 */
  function add(key: string, tab: PanelTab, reveal = false, after?: string) {
    const existing = find(tab.id)
    if (existing?.key === key) {
      if ((Object.keys(tab) as (keyof PanelTab)[]).some((field) => tab[field] !== existing.tab[field]))
        patchScope(key, { side: existing.scope.side.map((t) => (t.id === tab.id ? tab : t)) })
    } else {
      if (existing) {
        detach([tab.id])
        reveal ||= existing.scope.sideActive === tab.id && existing.scope.open
      }
      const { side, sideActive } = scopeAt(key),
        index = after ? side.findIndex((t) => t.id === after) : -1
      patchScope(key, {
        side: index < 0 ? [...side, tab] : [...side.slice(0, index + 1), tab, ...side.slice(index + 1)],
        sideActive: reveal ? tab.id : sideActive ?? tab.id
      })
    }
    if (reveal && !suppressReveal) activate(tab.id)
  }
  /** 去看这个标签：选中它、展开右栏、离开主视图，并把焦点交给它。只是换当前标签（关闭后的接替）不走这里。 */
  function activate(id: string) {
    const found = find(id)
    if (!found || lifetime.disposed) return false
    snapshots.keepSelection(found.key)
    successor = null
    setOpen(found.key, true, id)
    store.setState((s) => ({ fullView: s.fullView && 'tabs', focusRevision: s.focusRevision + 1 }))
    kinds.of(found.tab.kind)?.select?.(found.tab)
    return true
  }
  /** 只从面板上拿掉标签、选好接替的，不动资源。返回拿掉的标签。 */
  function detach(ids: readonly string[]) {
    const gone = new Set(ids),
      detached: PanelTab[] = []
    closing.drop(gone)
    for (const [key, scope] of store.getState().scopes) {
      const side = scope.side.filter((tab) => !gone.has(tab.id))
      if (side.length === scope.side.length) continue
      detached.push(...scope.side.filter((tab) => gone.has(tab.id)))
      let { sideActive } = scope
      if (!sideActive || gone.has(sideActive)) {
        const index = scope.side.findIndex((tab) => tab.id === sideActive)
        sideActive = side[Math.min(Math.max(0, index), side.length - 1)]?.id ?? null
      }
      patchScope(key, { side, sideActive, ...(side.length ? {} : { open: false, autoCollapsed: false }) })
    }
    if (!current().side.length) store.setState({ fullView: null })
    return detached
  }
  /** 关掉标签并释放资源。关掉的正是当前标签时由相邻的接替。 */
  function remove(ids: readonly string[]) {
    const before = view().active,
      detached = detach(ids)
    // 释放资源时各运行时会自己挑接替者（关掉当前网页后浏览器运行时把剩下的某个网页记为当前），经资源订阅回来
    // 不能再「展开并选中」它，否则会盖掉面板的选择，例如新标签页里打开审阅后又跳回网页标签。
    withRevealSuppressed(() => {
      // 全部释放完再同步：中途同步会把还没轮到释放的资源又登记成标签
      paused++
      try {
        for (const tab of detached) kinds.of(tab.kind)?.release?.(tab)
      } finally {
        paused--
        sync()
      }
      // 只换当前标签：看着主视图的继续看主视图，要不要交出焦点由界面定
      const { active, open, tabs } = view(),
        next = open && active && active !== before ? find(active)?.tab : undefined
      if (!next) return
      successor = tabs ? next.id : null
      kinds.of(next.kind)?.select?.(next)
    })
  }
  function toggleFlag(key: string | null, flag: 'treeOpen' | 'reviewTreeOpen') {
    if (key) patchScope(key, { [flag]: !scopeAt(key)[flag] })
  }
  /** 主列停在哪个功能的页面上：功能页，或它声明的模式的主页面；都不是时为 undefined。 */
  function pageFeature() {
    const { page } = navigation.store.getState()
    if (page.kind === 'mode') {
      const feature = features.modeOf(page.id)?.feature
      return feature && { id: feature.id, view: feature.mode.view }
    }
    return page.kind === 'feature' ? features.registry.store.getState().registrations.find((r) => r.feature.id === page.id)?.feature : undefined
  }
  /**
   * 当前视图托管的会话：已安排页（选中的任务或运行）与声明了 `view.session` 的功能页。这类视图的主列显示自己的会话，
   * 右栏、子 agent 与作用于主列的快捷键都跟着它，首页的当前会话保持不变。首页与不托管会话的视图返回 undefined。
   */
  function hosted(): { session: string | null } | undefined {
    if (navigation.store.getState().page.kind === 'automations') return app.automations ? { session: shownSessionId(app.automations.store.getState()) } : undefined
    const view = pageFeature()?.view
    return view?.session ? { session: view.session() } : undefined
  }
  /** 要打开的内容属于别的会话时切过去；托管会话的视图不切，否则会把首页换成那条会话并跳回首页，打开随之落空。 */
  function follow(ownerId: string) {
    if (!hosted()) app.chatNavigation.openSession(app.sideChats.sourceOf(ownerId) ?? ownerId)
  }
  function mainSessionId() {
    const view = hosted()
    return view ? view.session : app.workspace.store.getState().currentSessionId
  }
  /** 右栏此刻归谁、能不能用。 */
  function place() {
    const { page, settings } = navigation.store.getState(),
      feature = pageFeature(), view = feature?.view,
      hosting = hosted(), id = mainSessionId()
    // 托管会话的视图此刻没有会话、又声明了 `sidePanel` 时，右栏按功能页自己的来（作用域 `feature:<id>`），
    // 例如页面上的建议还没有会话，卡片上的链接仍能在右栏浏览器打开；有会话时右栏跟着会话。
    const bySession = hosting ? !!hosting.session || !view?.sidePanel : page.kind === 'chat',
      own = bySession ? undefined : view,
      key = bySession ? (id ? chatScopeKey(id) : null) : feature && own?.sidePanel ? featureKey(feature.id) : null
    // 远程设备上的会话没有右栏：文件、Git、本轮改动、终端、浏览器都是本机的（lib/session-location.ts）
    const session = id ? app.workspace.getSession(id) : undefined, remote = onRemoteDevice(session)
    return {
      id, key, session,
      /** 功能页自带的标签（`sidePanel: 'tab'`），第一次进入时放一个。 */
      ownTab: key && own?.sidePanel === 'tab' ? feature : undefined,
      local:
        bySession && !remote && !!session && !session.archived &&
        !!resolveSessionWorkspace(session, [...app.workspace.store.getState().projects]).cwd,
      available:
        !settings && !remote && !!key &&
        // 只借用浏览器的页面有网页时才有右栏
        (own?.sidePanel !== 'browser' || kinds.resources().some((item) => item.tab.kind === 'browser' && item.key === key)) &&
        !(own?.sidePanelVisible && !own.sidePanelVisible())
    }
  }
  /** 让面板与页面、会话和各资源对上。资源各有自己的 store，也会从面板之外打开、关闭、换会话。 */
  function sync() {
    if (lifetime.disposed) return
    if (paused || syncing) {
      dirty = true
      return
    }
    syncing = true
    try {
      do {
        dirty = false
        const { id, key, session, ownTab } = place()
        if (id !== store.getState().mainSessionId) store.setState({ mainSessionId: id })
        if (key !== store.getState().scopeKey) {
          store.setState({ scopeKey: key, fullView: null, dragging: null })
          closing.cancel()
        }
        // 等应用整体 ready 再恢复面板作用域，避免启动阶段在 phase='starting' 时提前挂载需要宿主会话的插件标签；
        // 归档会话只读预览也不恢复活跃面板标签，取消归档后再正常恢复。
        if (
          key &&
          app.workspace.store.getState().ready &&
          app.store.getState().phase === 'ready' &&
          !(isChatScope(key) && session?.archived)
        )
          withRevealSuppressed(() => snapshots.restore(key))
        // 恢复之后再判断：只借用浏览器的页面，恢复出网页才有右栏
        const { local, available } = place()
        if (available !== store.getState().available || local !== store.getState().localAvailable)
          store.setState({ available, localAvailable: local })
        for (const { key, tab, after } of kinds.resources()) add(key, tab, false, after)
        const gone: string[] = []
        for (const [key, scope] of store.getState().scopes)
          for (const tab of scope.side) {
            const home = kinds.of(tab.kind)?.home?.(tab)
            if (home === null) gone.push(tab.id)
            else if (home && home !== key) add(home, tab)
          }
        // 资源已经没了，只去掉标签；插件撤销时也由它自己回收，不调用已撤销定义的 dispose。
        if (gone.length) detach(gone)
        if (ownTab && key && !initializedFeatures.has(key)) {
          initializedFeatures.add(key)
          if (!snapshots.has(key)) openFeature(ownTab.id)
        }
      } while (dirty && !lifetime.disposed)
    } finally {
      syncing = false
    }
    schedulePersist()
  }
  lifetime.add(
    app.attachPanelTransfer((from, to) => {
      paused++
      return (completed) => {
        try {
          const oldKey = chatScopeKey(from),
            newKey = chatScopeKey(to),
            scopes = new Map(store.getState().scopes),
            previous = scopes.get(oldKey)
          if (!completed || lifetime.disposed || !previous) return
          const moved = new Set(previous.side.map((tab) => tab.id)),
            side = previous.side.map((tab) => kinds.of(tab.kind)?.transfer?.(tab, from, to) ?? tab)
          for (const tab of scopes.get(newKey)?.side ?? []) if (!moved.has(tab.id)) side.push(tab)
          scopes.set(newKey, { ...previous, side })
          scopes.delete(oldKey)
          store.setState({ scopes })
          snapshots.transfer(oldKey, newKey)
        } finally {
          paused--
          sync()
        }
      }
    })
  )
  /** 这时资源的变化是面板自己引起的，或正随会话搬家，不代表谁要看它。 */
  const ignoresResources = () => suppressReveal || syncing || paused > 0
  function revealResource(id: string | undefined) {
    if (!id || ignoresResources()) return
    const f = find(id)
    if (!f) return
    // 后台 Agent 开页只登记；完整视图正看主会话时不能抢走输入焦点。
    if (f.key === store.getState().scopeKey && store.getState().fullView !== 'main') activate(id)
    else {
      snapshots.keepSelection(f.key)
      setOpen(f.key, true, id)
    }
  }
  /**
   * agent 开新页只让侧栏跟上当前标签，不展开、不改焦点。
   * 侧栏收着时，用户之后展开看到的就是 agent 刚开的那个；侧栏已由用户展开时，标签切过去，
   * 焦点留在用户当前所在的位置（不走 activate：它会把焦点交给右栏、把用户从主视图切走）。
   */
  function followResource(id: string) {
    if (ignoresResources()) return
    const f = find(id)
    if (!f || f.scope.sideActive === id) return
    snapshots.keepSelection(f.key)
    patchScope(f.key, { sideActive: id })
  }
  lifetime.add(
    app.browserRuntime.store.subscribe((state, before) => {
      if (
        state.tabs === before.tabs &&
        state.active === before.active &&
        state.panels === before.panels
      )
        return
      const activeBefore = new Map<string, string | null>()
      for (const [key, scope] of store.getState().scopes) activeBefore.set(key, scope.sideActive)
      sync()
      for (const [ownerId, id] of state.active) {
        const previousActive = before.active.get(ownerId)
        // 原当前浏览器标签从 runtime 侧被关掉（如纯下载空标签自动关闭、网页自闭或轮末清理）时，
        // 不能当作「用户要看接替标签」而弹开已收起的右栏或抢占非网页标签（如审阅/文件）；
        // 仅当被关标签正是右栏当前标签且 runtime 回退到其来源标签 openerId 时，静默跟到该标签。
        if (previousActive && !state.tabs.has(previousActive)) {
          const closed = before.tabs.get(previousActive)
          if (
            closed?.openerId &&
            closed.openerId === id &&
            activeBefore.get(scopeFor(ownerId)) === previousActive
          )
            followResource(id)
          continue
        }
        // agent 新开的页（这次更新才出现、带着本轮的 turnId，含 agent 标签里弹出的新页）只跟上当前标签。
        // 用户自己开的标签、点画中画画面选中已有标签，仍按原样展开并聚焦。
        const agentOpened = !before.tabs.has(id) && !!state.tabs.get(id)?.turnId
        if (
          state.panels.has(ownerId) &&
          (previousActive !== id || !before.panels.has(ownerId))
        )
          agentOpened ? followResource(id) : revealResource(id)
        // 面板收着时，当前标签的任何变化都只跟上、不展开：不分 agent 新开的页还是用户的操作（例如关掉当前标签后切到剩下的那个）。
        // 有意比上面的注释宽：右栏记住当前标签，下次展开时显示的就是它。
        else if (!state.panels.has(ownerId) && previousActive !== id) followResource(id)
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
        f.scope.open && f.scope.sideActive === id
      if (!showing) revealResource(id)
    })
  )
  // agent 要求收起标签（browser_show 的 visible: false，照 Codex）：只有这个标签正显示在它的面板里（面板开着、当前标签是它）
  // 才收起右栏；显示着别的标签或面板本来收着，什么都不变。按面板自己的状态判断，不看用户此刻停在哪个对话：
  // 用户回到那个对话时，看到的也是 agent 要求的收起。收起与用户手动收起相同，窗口变宽时不会自己再展开。
  lifetime.add(
    app.browserRuntime.onHideRequest((id) => {
      const f = find(id)
      if (f?.scope.open && f.scope.sideActive === id) setOpen(f.key, false)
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
  lifetime.add(navigation.store.subscribe(sync))
  lifetime.add(features.store.subscribe(sync))
  lifetime.add(
    features.registry.store.subscribe((state, before) => {
      for (const { feature } of before.registrations.filter((r) => !state.registrations.includes(r))) {
        const key = featureKey(feature.id), scopes = new Map(store.getState().scopes), page = scopes.get(key)
        snapshots.forgetTabs(key)
        // 它自己页面的右栏整个作废
        if (!page) continue
        for (const tab of page.side) if (tab.kind === 'browser') app.browserRuntime.closeTab(tab.id)
        scopes.delete(key)
        store.setState({ scopes })
        snapshots.forgetScope(key)
      }
      sync()
      // 只在注册集合变化时补回新插件的快照，避免 invalidate() 反复扫描所有会话。
      const added = state.registrations.filter((r) => !before.registrations.includes(r))
      if (added.length) snapshots.restoreFeatures(new Set(added.map((r) => featureKey(r.feature.id))))
    })
  )
  function browserOnly() {
    // 托管会话的视图有会话时右栏属于那个会话，不受页面 `sidePanel` 限制（与 sync 中 host 的判断一致）。
    if (hosted()?.session) return false
    return pageFeature()?.view?.sidePanel === 'browser'
  }
  function openFeature(id: string, data?: unknown) {
    const key = store.getState().scopeKey,
      registration = features.registry.store
        .getState()
        .registrations.find((r) => r.feature.id === id),
      spec = registration?.feature.sidePanelTab
    if (!key || !registration || !spec || !supportsSidePanel(spec.surfaces) || browserOnly() || !store.getState().available) return false
    try {
      if (data === undefined && !spec.create.available()) return false
      if (spec.singleton) {
        const found = current().side.find(tab => tab.kind === featureKey(id))
        if (found) return activate(found.id)
      }
      add(
        key,
        {
          id: genId('feature-tab:'),
          kind: featureKey(id),
          data: data === undefined ? spec.create.data() : data,
          registration
        },
        true
      )
      return true
    } catch (error) {
      logger.error('[react:panels] feature create failed', { id, error })
      return false
    }
  }
  function openBrowser(after?: string, url = BROWSER_BLANK_URL) {
    const key = store.getState().scopeKey
    const reachable = store.getState().available || (!navigation.store.getState().settings && browserOnly())
    if (!key || !reachable) return false
    return withRevealSuppressed(() => {
      const tab = app.browserRuntime.openUserTab(ownerOfScope(key), url)
      if (!tab) return false
      // 资源订阅会同步登记默认位置，统一在此校正指定插入点。
      detach([tab.id])
      add(key, { id: tab.id, kind: 'browser', ownerId: tab.sessionId }, false, after)
      activate(tab.id)
      return true
    })
  }
  function openFile(path = '', ownerId = mainSessionId() ?? '', preview = false, line?: number) {
    if (path && resolveFileReference(path).kind !== 'local') return false
    if (!app.workbench || !ownerId || lifetime.disposed || browserOnly() || !app.workspace.getSession(ownerId) || app.workspace.getSession(ownerId)?.archived) return false
    const key = scopeFor(ownerId)
    if (key !== store.getState().scopeKey) follow(ownerId)
    if (key !== store.getState().scopeKey) return false
    const scope = scopeAt(key)
    // 链接共用一个预览槽；文件树/菜单入口把槽固定。
    const same = scope.side.find(t => t.kind === 'file' && sameFile(t.path, path))
    if (same?.kind === 'file') path = same.path
    // 槽里的改动先写完再换；写不了的留在原标签，另开一个
    const slot = same ?? scope.side.find(t => t.kind === 'file' && (preview ? t.preview && !closing.needsAnswer(t.id) : t.path === ''))
    if (!same && slot?.kind === 'file' && closing.unsavedFile([slot.id])) {
      void app.workbench.files.settle(slot.path).then(() => openFile(path, ownerId, preview, line))
      return true
    }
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
    const same = f.scope.side.find(t => t.kind === 'file' && t.id !== id && sameFile(t.path, path))
    if (same && same.kind === 'file') {
      if (line !== undefined) {
        patchScope(f.key, { side: f.scope.side.map(t => t.id === same.id ? { ...same, line, revealSeq: (same.revealSeq ?? 0) + 1 } : t) })
      }
      activate(same.id)
      return
    }
    // 原来的文件先写完再换；写不了的留在原标签，新文件另开一个
    const unsaved = sameFile(currentTab.path, path) ? undefined : closing.unsavedFile([id])
    if (unsaved?.reason === 'pending') {
      void app.workbench!.files.settle(unsaved.path).then(() => updateFile(id, path, line))
      return
    }
    if (unsaved) {
      add(f.key, { id: genId('file:'), kind: 'file', ownerId: currentTab.ownerId, path, line, revealSeq: 1 }, true, id)
      return
    }
    patchScope(f.key, { side: f.scope.side.map(t => t.id === id ? { ...currentTab, path, preview: undefined, line, revealSeq: line !== undefined ? (currentTab.revealSeq ?? 0) + 1 : currentTab.revealSeq } : t) })
  }
  /** 改名或移动文件、文件夹：所有会话里开着它（或它下面文件）的标签跟到新路径。 */
  async function renameFile(from: string, run: () => Promise<string>) {
    const to = await app.workbench!.files.rename(from, run)
    if (lifetime.disposed) return
    for (const [key, scope] of store.getState().scopes) {
      const side = scope.side.map(tab =>
        tab.kind === 'file' && tab.path && isPathWithin(from, tab.path)
          ? { ...tab, path: remapWorktreeCwd(from, to, tab.path) }
          : tab
      )
      if (side.some((tab, index) => tab !== scope.side[index])) patchScope(key, { side })
    }
  }
  function openReview(ownerId = mainSessionId() ?? '', turnId?: string, path?: string) {
    if (!app.workbench || !ownerId || browserOnly() || lifetime.disposed || app.workspace.getSession(ownerId)?.archived) return false
    const key = scopeFor(ownerId)
    if (key !== store.getState().scopeKey) follow(ownerId)
    if (key !== store.getState().scopeKey) return false
    // 每个作用域只保留一个审阅标签，切换文件或轮次时就地更新。
    const scope = scopeAt(key),
      old = scope.side.find(t => t.kind === 'review')
    const tab: PanelTab = { id: old?.id ?? genId('review:'), kind: 'review', ownerId, path, revealSeq: (old?.kind === 'review' ? old.revealSeq ?? 0 : 0) + 1 }
    const selection = scope.review ?? { scope: app.workbench.store.getState().scope }
    patchScope(key, { review: { ...selection, scope: turnId ? 'lastTurn' : selection.scope, turnId } })
    if (old) patchScope(key, { side: scope.side.map(t => t.id === tab.id ? tab : t) })
    else add(key, tab)
    activate(tab.id)
    return true
  }
  lifetime.add(app.content.attachWorkspace({ file: (path, id, line) => openFile(path, id, true, line), review: (summary, index) => openReview(summary.sessionId, summary.turnId, summary.files[index]?.path), browser: (url, ownerId) => { if (ownerId && app.workspace.getSession(ownerId)?.archived) return false; if (ownerId) follow(ownerId); return openBrowser(undefined, url) } }))
  /** 只在当前作用域内重排，不更换标签实例或释放关联资源。 */
  function move(id: string, before?: string) {
    const f = find(id)
    if (!f || f.key !== store.getState().scopeKey) return false
    if (before === id) return true
    const side = f.scope.side.filter(tab => tab.id !== id)
    const index = before ? side.findIndex(tab => tab.id === before) : -1
    side.splice(index < 0 ? side.length : index, 0, f.tab)
    patchScope(f.key, { side })
    return activate(id)
  }
  /** 展开或收起右栏，不新建标签。 */
  function setSideOpen(open: boolean) {
    const { available, scopeKey } = store.getState()
    if (available && scopeKey && current().open !== open) setOpen(scopeKey, open)
  }
  function toggleSide() {
    if (!store.getState().available) return
    const { open, side } = current()
    if (!open && !side.length) openBrowser()
    else setSideOpen(!open)
  }
  function reopen() {
    const key = store.getState().scopeKey
    if (!key) return false
    return withRevealSuppressed(() => {
      const item = closing.reopen(key)
      if (!item) return false
      add(key, item.tab)
      return move(item.tab.id, item.before)
    })
  }
  function adjacent(offset: -1 | 1) {
    const { side, sideActive } = current(), ids = side.map((t) => t.id), { fullView } = store.getState()
    if (fullView) {
      const next = adjacentFullViewItem(ids, sideActive, fullView === 'main', offset)
      if (next.kind === 'main') store.setState({ fullView: 'main' })
      else activate(next.id)
    } else if (ids.length)
      activate(ids[(Math.max(0, ids.indexOf(sideActive ?? '')) + offset + ids.length) % ids.length]!)
  }
  /** 标签的固定快捷键，宿主界面与网页里按同一个键结果相同。`from` 是按键所在的网页标签。返回 false 是这个页面不认这个键。 */
  function shortcut(action: TabShortcut, from = current().sideActive) {
    if (action === 'new-tab') {
      if (browserOnly()) return false
      openBrowser(from ?? undefined)
    } else if (action === 'reopen-closed-tab') reopen()
    // 看不见标签时（右栏收着、完整视图里看着主列）不关：关掉什么用户看不到
    else if (action === 'close-other-tabs') {
      if (view().tabs) closing.close(current().side.flatMap((tab) => tab.id === from ? [] : [tab.id]))
    } else adjacent(action === 'previous-tab' ? -1 : 1)
    return true
  }
  if (app.automations) lifetime.add(app.automations.store.subscribe(sync))
  sync()
  return {
    store,
    current,
    view,
    find,
    activate,
    close: (ids: readonly string[]) => closing.close(ids),
    /** 关标签前的询问。 */
    closing,
    /** 主列与右栏的分界线。 */
    split,
    move,
    openBrowser,
    mainSessionId,
    /** 当前视图托管着会话（见 `hosted`）：主列的快捷键与右栏照常可用，作用在托管的会话上。 */
    hosting: () => !!hosted(),
    /** 新标签工具复用原位置；打开失败保留空白页，已有单例只激活，不搬动或销毁它。 */
    replaceBlank(id: string, run: () => unknown) {
      const source = find(id)
      if (!source || source.key !== store.getState().scopeKey || app.browserRuntime.store.getState().tabs.get(id)?.url !== BROWSER_BLANK_URL) return
      const before = new Set(current().side.map(tab => tab.id))
      run()
      const { side, sideActive } = current()
      const target = sideActive && sideActive !== id ? find(sideActive)?.tab : side.find(tab => !before.has(tab.id))
      if (!target || target.id === id) return
      if (!before.has(target.id)) move(target.id, id)
      remove([id])
    },
    openFeature,
    /** 快速唤起只查当前会话。已选中时仍重新激活，把键盘焦点从聊天输入框交还给标签。 */
    focusOrOpenFeature(id: string) {
      if (!store.getState().available || browserOnly()) return false
      const { side, sideActive } = current()
      const kind = featureKey(id)
      const tab = side.find(tab => tab.id === sideActive && tab.kind === kind) ?? side.find(tab => tab.kind === kind)
      return tab ? activate(tab.id) : openFeature(id)
    },
    toggleSide,
    setSideOpen,
    reopen,
    adjacent,
    shortcut,
    browserOnly,
    /**
     * 关掉当前标签后由 `id` 接替时返回一次 true：它不是用户要看的，正在主列里输入时不该把焦点拿走。
     * 只问一次，之后收起再展开等照常交焦点。
     */
    takeSuccession(id: string) {
      const succeeded = successor === id
      if (succeeded) successor = null
      return succeeded
    },
    /** 拖动右栏手柄时进出完整视图（照 Codex 拖过最宽吸附成全宽）。 */
    setFullView(full: boolean) {
      if (view().open && view().full !== full) store.setState({ fullView: full ? 'tabs' : null })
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
      store.setState((s) => ({ fullView: s.fullView ? null : 'tabs' }))
    },
    showMainView() {
      if (store.getState().fullView) store.setState({ fullView: 'main' })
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
    /** 窗口变窄越线：收起当前的右栏，记在这个会话上。 */
    autoCollapse() {
      const key = store.getState().scopeKey
      if (key && current().open) patchScope(key, { open: false, autoCollapsed: true })
    },
    /** 窗口变宽越线：展开所有自动收起的，中途换过会话的也算。 */
    autoRestore() {
      for (const [key, scope] of store.getState().scopes)
        if (scope.autoCollapsed) patchScope(key, { open: true, autoCollapsed: false })
    },
    beginDrag(id: string) {
      const f = find(id)
      if (f && f.key === store.getState().scopeKey) {
        store.setState({ dragging: { id, scopeKey: f.key } })
        app.browserRuntime.blockInteraction(true)
      }
    },
    endDrag() {
      store.setState({ dragging: null })
      app.browserRuntime.blockInteraction(false)
    },
    updateFeature<D>(featureId: string, tabId: string, update: (data: D) => D) {
      const f = find(tabId)
      if (
        !f ||
        f.tab.kind !== featureKey(featureId) ||
        !('registration' in f.tab) ||
        !features.registry.store.getState().registrations.includes(f.tab.registration)
      )
        return
      try {
        const tab = { ...f.tab, data: update(f.tab.data as D) }
        patchScope(f.key, {
          side: f.scope.side.map((t) => (t.id === tabId ? tab : t))
        })
      } catch (error) {
        logger.warn('[react:panels] feature update failed', { featureId, tabId, error })
      }
    },
    openFile, updateFile, renameFile, openReview,
    pinFile(id: string) { const f = find(id); if (f?.tab.kind === 'file') patchScope(f.key, { side: f.scope.side.map(t => t.id === id ? { ...f.tab, preview: undefined } : t) }) },
    toggleTree: (key = store.getState().scopeKey) => toggleFlag(key, 'treeOpen'),
    toggleReviewTree: (key = store.getState().scopeKey) => toggleFlag(key, 'reviewTreeOpen'),
    selectReview(key: string, review: ReviewSelection) { patchScope(key, { review }) },
    persist: snapshots.write,
    dispose() {
      if (lifetime.disposed) return
      snapshots.write()
      lifetime.dispose()
      closing.cancel()
      split.dispose()
      app.browserRuntime.blockInteraction(false)
      store.setState({ scopes: new Map(), dragging: null, available: false })
    }
  }
}
export type ReactPanels = ReturnType<typeof createPanels>
