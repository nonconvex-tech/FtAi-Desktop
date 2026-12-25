import { onRemoteDevice } from '@/lib/session-location'
import { createStore } from 'zustand/vanilla'
import type { FeatureTab } from '@ftai/plugin-sdk/features'
import type { PanelPreferencesService } from '@/services/panel-preferences.service'
import { featureKey, isFeatureKey } from '@/lib/feature-ids'
import { normalizeReviewSelection, type ReviewSelection } from '@/lib/change-scope'
import { createLifetime } from '@/lib/lifetime'
import { genId } from '@/lib/utils'
import { logger } from '@/lib/logger'
import { resolveFileReference } from '@/lib/local-file-reference'
import { filePathKey } from '@/lib/path-display'
import { resolveSessionWorkspace, isPathWithin, remapWorktreeCwd } from '@/lib/workspace'
import { normalizeScopeKey, chatScopeKey, isChatScope, ownerOfScope } from '../side-panel-scope'
import { adjacentFullViewItem } from '@/lib/workspace-layout'
import { normalizePanelSnapshot, supportsSidePanel } from '@/lib/panel-tabs'
import {
  changePanelRatioFromWidth,
  defaultChangePanelWidth
} from '@/lib/app-layout'
import { isAllowedBrowserTabUrl, BROWSER_BLANK_URL } from '@shared/browser/browser-navigation'
import type { TabShortcut } from '@shared/tab-shortcuts'
import { normalizeSiteOrigin } from '@shared/browser/browser-site-origin'
import { parseBrowserTabKeep } from '@/lib/browser/agent/browser-tab-lease'
import type { ReactApplication } from './application'
import { shownSessionId } from './automations'
import type { FeatureHost } from './feature-host'
import type { FeatureRegistration } from './features'
import type { ReactNavigation } from './navigation'
import type { SaveProblem, UnsavedReason } from './open-files'

export type PanelTab =
  | { id: string; kind: 'browser'; ownerId: string }
  | { id: string; kind: 'file'; ownerId: string; path: string; preview?: boolean; line?: number; revealSeq?: number }
  | { id: string; kind: 'review'; ownerId: string; path?: string; revealSeq?: number }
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
  sideActive: string | null
  open: boolean
  /** 窗口变窄时自动收起的，变宽后恢复；用户自己开合过就不算了。 */
  autoCollapsed: boolean
  /** 文件预览标签右侧的工作区目录树开关；对齐 Codex 默认收起，避免单文件预览被目录树挤占。 */
  treeOpen: boolean
  /** 审阅面板右侧的改动过滤树开关；与文件目录树独立，默认收起，与文件目录树一致。 */
  reviewTreeOpen: boolean
  /** 「更改」面板选的对比范围；没选过时为 null，用最近一次从菜单里选的。 */
  review: ReviewSelection | null
}
/** 右栏此刻怎么显示。界面、快捷键、画中画与 MCP 都从这里判断，不各自拼。 */
export interface PanelView {
  /** 右栏展开着。 */
  open: boolean
  /** 完整视图：主列与标签轮流占满工作区。 */
  full: boolean
  /** 主列看得见。 */
  main: boolean
  /** 当前标签看得见。 */
  tabs: boolean
  /** 当前标签，看不见时也给。 */
  active: string | null
}
export function panelView(state: {
  scopes: ReadonlyMap<string, PanelScopeState>
  scopeKey: string | null
  available: boolean
  fullView: 'tabs' | 'main' | null
}): PanelView {
  const scope = state.scopeKey ? state.scopes.get(state.scopeKey) : undefined,
    open = state.available && !!scope?.open
  return {
    open,
    full: open && state.fullView !== null,
    main: !open || state.fullView !== 'tabs',
    tabs: open && state.fullView !== 'main',
    active: scope?.sideActive ?? null
  }
}
/** 关标签前要用户决定的文件：手动保存的可以现在保存，保存没成功的只能放弃或回去处理。 */
export interface FileClosePrompt {
  tabId: string
  path: string
  reason: 'manual' | SaveProblem['kind']
}
export type FileCloseAnswer = 'save' | 'discard' | 'cancel'
/** SDK 只接收声明过的标签值，注册所有者与代际记录留在核心内部。 */
export function featureTabValue(tab: FeatureTab): FeatureTab {
  return { id: tab.id, kind: tab.kind, data: tab.data }
}
interface RawScope {
  tabs?: unknown
  activeIndex?: unknown
  [key: string]: unknown
}
interface Closed {
  tab: unknown
  index: number
  rightIds: string[]
}
const empty = (): PanelScopeState => ({
  side: [],
  sideActive: null,
  open: false,
  autoCollapsed: false,
  treeOpen: false,
  // 变更文件树默认收起释放 Diff 阅读宽度，顶栏 HoverCard 提供即时快跳。
  reviewTreeOpen: false,
  review: null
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
  navigation: ReactNavigation,
  preferences?: PanelPreferencesService
) {
  const lifetime = createLifetime((error) => logger.error('[react:panels] cleanup failed', error))
  let saved = preferences?.read()
  const raw = new Map<string, RawScope>()
  for (const [key, value] of Object.entries(saved?.scopes ?? {})) {
    const normalized = normalizeScopeKey(key)
    if (normalized && record(value)) raw.set(normalized, normalizePanelSnapshot(value))
  }
  /** 上次运行里展开着、这次还没用到的作用域；用到之后以作用域自己的状态为准。 */
  const savedOpen = new Set(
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
    /** 本地文件、审阅和终端需要可用的本机会话目录，与右栏是否展开无关。 */
    localAvailable: false,
    ratio: clampRatio(savedPanelRatio),
    /** 完整视图里正在看标签还是主列；null 是两者并排。 */
    fullView: null as 'tabs' | 'main' | null,
    dragging: null as { id: string; scopeKey: string } | null,
    focusRevision: 0,
    closePrompt: [] as string[],
    fileClosePrompt: null as FileClosePrompt | null,
    skipSideChatConfirmation: saved?.skipSideChatConfirmation ?? false,
    width: 0,
    height: 0,
    left: 0,
    top: 0,
    /** 正在拖右栏手柄：拖动中右栏收起或进完整视图时手柄也要留着，才能拖回来（照 Codex）。 */
    resizing: false
  }))
  saved = undefined
  const closed = new Map<string, Closed[]>(),
    restored = new Set<string>(),
    initializedFeatures = new Set<string>(),
    restoredFeatureItems = new WeakMap<object, FeatureRegistration>(),
    // 插件可晚于工作区注册。借助快照项对应的运行时 id 找回相邻位置，未恢复的选中项单独保留。
    snapshotTabIds = new WeakMap<object, string>(),
    deferredSelection = new Map<string, object>()
  let answerFileClose: ((answer: FileCloseAnswer) => void) | undefined
  let syncing = false,
    dirty = false,
    suppressReveal = false,
    persistQueued = false,
    transferring = false,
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
  const scopeAt = (key: string): PanelScopeState =>
    store.getState().scopes.get(key) ?? { ...empty(), open: savedOpen.has(key) }
  const current = () => {
    const key = store.getState().scopeKey
    return key ? scopeAt(key) : empty()
  }
  const view = () => panelView(store.getState())
  const find = (id: string) => {
    for (const [key, scope] of store.getState().scopes) {
      const tab = scope.side.find((tab) => tab.id === id)
      if (tab) return { key, scope, tab }
    }
    return undefined
  }
  function writeScope(key: string, value: PanelScopeState) {
    if (lifetime.disposed) return
    savedOpen.delete(key)
    store.setState({ scopes: new Map(store.getState().scopes).set(key, value) })
    schedulePersist()
  }
  function patchScope(key: string, patch: Partial<PanelScopeState>) {
    writeScope(key, { ...scopeAt(key), ...patch })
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
  /** 从快照中的下一个仍在场的标签定位插入点，不依赖已被过滤或关闭的标签数量。 */
  function snapshotSlot(source: unknown[], index: number, tabs: readonly PanelTab[]) {
    for (let i = index + 1; i < source.length; i++) {
      const item = source[i]
      if (!record(item)) continue
      const id = snapshotTabIds.get(item)
      if (!id) continue
      const next = tabs.findIndex(tab => tab.id === id)
      if (next >= 0) return next
    }
    return tabs.length
  }
  function persist() {
    if (!preferences) return
    const scopes: Record<string, unknown> = Object.fromEntries(raw)
    const handled = new Set<string>(['browser', 'subAgent', ...(app.workbench ? ['file', 'review'] : [])])
    for (const r of features.registry.store.getState().registrations) handled.add(featureKey(r.feature.id))
    for (const [key, scope] of store.getState().scopes) {
      // 后台资源可能早于会话就绪，不能用未恢复的空工作区覆盖已保存的标签。
      if (!restored.has(key) && raw.has(key)) continue
      const original = raw.get(key) ?? {}
      const source = Array.isArray(original.tabs) ? original.tabs : []
      // 没有工作台时的文件、审阅，尚未注册的插件标签等留在原位置，不能因启动早期的写回而丢失。
      const deferred = new Map<string, unknown[]>()
      const live = new Set(scope.side.map(tab => tab.id))
      let waiting: unknown[] = []
      for (const item of source) {
        if (!record(item)) continue
        if (!handled.has(String(item.kind))) waiting.push(item)
        else if (waiting.length) {
          // 以仍在场的右邻居作锚点，避免为每个未就绪的标签重扫快照。
          const id = snapshotTabIds.get(item)
          if (id && live.has(id)) {
            deferred.set(id, waiting)
            waiting = []
          }
        }
      }
      const tabs: unknown[] = []
      let selected: unknown = deferredSelection.get(key)
      for (const tab of scope.side) {
        const before = deferred.get(tab.id)
        if (before) tabs.push(...before)
        const value = serialize(tab)
        if (value === undefined) continue
        if (tab.id === scope.sideActive) selected ??= value
        tabs.push(value)
      }
      tabs.push(...waiting)
      scopes[key] = {
        ...original,
        tabs,
        activeIndex: Math.max(0, tabs.indexOf(selected)),
        fileTreeOpen: scope.treeOpen,
        reviewTreeOpen: scope.reviewTreeOpen,
        // 从对话里打开的那一轮只在这次运行里有效
        review: scope.review ? { ...scope.review, turnId: undefined } : undefined
      }
    }
    try {
      preferences.writeScopes(scopes)
      // 自动收起的按展开着记：下次启动窗口够宽时照常展开
      const opened = [...store.getState().scopes].flatMap(([key, scope]) => scope.open || scope.autoCollapsed ? [key] : [])
      preferences.writeOpenScopes([...savedOpen, ...opened])
    } catch (error) {
      logger.warn('[react:panels] preferences failed', error)
    }
  }
  const parent = (ownerId: string) => app.sideChats.sourceOf(ownerId) ?? ownerId
  const scopeFor = (ownerId: string) =>
    isFeatureKey(ownerId) ? ownerId : chatScopeKey(parent(ownerId))
  function add(
    key: string,
    tab: PanelTab,
    reveal = false,
    after?: string
  ) {
    const existing = find(tab.id)
    if (existing && existing.key !== key) {
      removeNow([tab.id], false)
      reveal = reveal || (existing.scope.sideActive === tab.id && existing.scope.open)
    }
    const scope = scopeAt(key)
    if (!existing || existing.key !== key) {
      const tabs = [...scope.side],
        index = after ? tabs.findIndex((t) => t.id === after) : -1
      tabs.splice(index >= 0 ? index + 1 : tabs.length, 0, tab)
      writeScope(key, { ...scope, side: tabs, sideActive: reveal ? tab.id : scope.sideActive ?? tab.id })
    } else {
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
        patchScope(key, { side: scope.side.map((t) => t.id === tab.id ? tab : t) })
    }
    if (reveal && !suppressReveal) activate(tab.id)
  }
  /** 去看这个标签：选中它、展开右栏、离开主视图，并把焦点交给它。只是换当前标签（关闭后的接替）不走这里。 */
  function activate(id: string) {
    const found = find(id)
    if (!found || lifetime.disposed) return false
    // 用户已主动选过标签后，晚到的插件只补回位置，不抢选中态。
    deferredSelection.delete(found.key)
    successor = null
    setOpen(found.key, true, id)
    store.setState((s) => ({ fullView: s.fullView && 'tabs', focusRevision: s.focusRevision + 1 }))
    selectResource(found.tab)
    return true
  }
  /** 资源 store 的激活只为原业务消费者提供当前项；统一面板监听有重入门禁。 */
  function selectResource(tab: PanelTab) {
    if (tab.kind === 'browser') app.browserRuntime.select(tab.id)
    else if (tab.kind === 'mcpApp') app.mcpApps.setMode(tab.key, 'fullscreen')
    else if (tab.kind === 'sideChat') app.sideChats.show(tab.id)
    else if (tab.kind === 'subAgent') app.subAgents.open(tab)
  }
  function removeNow(ids: readonly string[], release = true) {
    const selected = new Set(ids),
      closing: PanelTab[] = []
    const prompt = store.getState().closePrompt
    if (prompt.some(id => selected.has(id))) store.setState({ closePrompt: prompt.filter(id => !selected.has(id)) })
    for (const [key, scope] of store.getState().scopes) {
      const tabs = scope.side.filter((tab) => !selected.has(tab.id))
      if (tabs.length === scope.side.length) continue
      closing.push(...scope.side.filter((tab) => selected.has(tab.id)))
      let sideActive = scope.sideActive
      if (!sideActive || selected.has(sideActive)) {
        const index = scope.side.findIndex((tab) => tab.id === sideActive)
        sideActive = tabs[Math.min(Math.max(0, index), tabs.length - 1)]?.id ?? null
      }
      writeScope(key, { ...scope, side: tabs, sideActive, ...(tabs.length ? {} : { open: false, autoCollapsed: false }) })
    }
    if (!current().side.length) store.setState({ fullView: null })
    if (!release) return
    // 接替的标签上面已经选好。释放资源时各运行时会自己挑接替者（关掉当前网页后浏览器运行时把剩下的某个网页记为当前），
    // 经资源订阅回来不能再「展开并选中」它，否则会盖掉面板的选择，例如新标签页里打开审阅后又跳回网页标签。
    withRevealSuppressed(() => {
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
    })
  }
  const sameFile = (a: string, b: string) => filePathKey(a) === filePathKey(b)
  /**
   * 这些标签关掉（或换成别的文件）后，第一个会丢掉改动的文件。别的标签还开着同一个文件时改动仍在那里，不算。
   */
  function unsavedFile(ids: readonly string[], ignored: readonly string[] = []) {
    const leaving = new Set(ids), files: Extract<PanelTab, { kind: 'file' }>[] = [], staying: string[] = []
    for (const scope of store.getState().scopes.values())
      for (const tab of scope.side) {
        if (tab.kind !== 'file' || !tab.path) continue
        if (leaving.has(tab.id)) files.push(tab)
        else staying.push(tab.path)
      }
    for (const tab of files) {
      if ([...staying, ...ignored].some(path => sameFile(path, tab.path))) continue
      const reason: UnsavedReason | null = app.workbench?.files.unsaved(tab.path) ?? null
      if (reason) return { tabId: tab.id, path: tab.path, reason }
    }
    return undefined
  }
  /** 标签里的改动自己写不进磁盘，要用户决定；这时不能把标签换成别的文件。 */
  function needsAnswer(id: string) {
    const reason = unsavedFile([id])?.reason
    return !!reason && reason !== 'pending'
  }
  function askFileClose(prompt: FileClosePrompt) {
    answerFileClose?.('cancel')
    store.setState({ fileClosePrompt: prompt })
    return new Promise<FileCloseAnswer>(resolve => {
      answerFileClose = answer => {
        answerFileClose = undefined
        store.setState({ fileClosePrompt: null })
        resolve(answer)
      }
    })
  }
  /**
   * 关标签前处理没保存的文件：能自动保存的写完，剩下的逐个问。返回 false 时一个标签都不关。
   * 每一步之后都按最新状态重新判断：等待期间用户可能又输入，「保存」也可能遇到冲突而要换一种问法。
   */
  async function settleFiles(ids: readonly string[]) {
    const files = app.workbench!.files, discarded: string[] = []
    for (let item = unsavedFile(ids); item; item = unsavedFile(ids, discarded)) {
      const { tabId, path, reason } = item
      if (reason === 'pending') {
        await files.settle(path)
        continue
      }
      const answer = await askFileClose({ tabId, path, reason })
      if (answer === 'save') await files.save(path)
      else if (answer === 'discard') discarded.push(path)
      else {
        // 回到这个文件，让用户处理
        if (find(tabId)?.key === store.getState().scopeKey) activate(tabId)
        return false
      }
    }
    discarded.forEach(files.forget)
    return !lifetime.disposed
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
    if (unsavedFile(valid)) {
      store.setState({ closePrompt: [] })
      void settleFiles(valid).then(ok => { if (ok) closeNow(valid.filter(id => !!find(id))) })
    } else closeNow(valid)
  }
  function closeNow(valid: readonly string[]) {
    for (const id of valid) {
      const f = find(id)!,
        item = serialize(f.tab)
      if (item) {
        const stack = closed.get(f.key) ?? []
        const index = f.scope.side.findIndex((tab) => tab.id === id)
        stack.push({ tab: item, index, rightIds: f.scope.side.slice(index + 1).map(tab => tab.id) })
        closed.set(f.key, stack.slice(-20))
      }
    }
    const before = view().active
    removeNow(valid)
    store.setState({ closePrompt: [] })
    // 关掉的正是当前标签时由相邻的接替。只换当前标签：看着主视图的继续看主视图，要不要交出焦点由界面定
    const { active, open, tabs } = view(),
      next = open && active && active !== before ? find(active)?.tab : undefined
    if (!next) return
    successor = tabs ? next.id : null
    withRevealSuppressed(() => selectResource(next))
  }
  function restoreItem(
    key: string,
    item: unknown,
    fromSnapshot = false
  ): PanelTab | undefined {
    if (!record(item)) return
    const ownerId = ownerOfScope(key)
    if (app.workbench && isChatScope(key) && (item.kind === 'file' || item.kind === 'review')) {
      const tabs = store.getState().scopes.get(key)?.side
      if (item.kind === 'review') {
        if (tabs?.some(tab => tab.kind === 'review')) return
        return { id: genId('review:'), kind: 'review', ownerId }
      }
      if (typeof item.path === 'string' && (!item.path || resolveFileReference(item.path).kind === 'local')) {
        if (tabs?.some(tab => tab.kind === 'file' && tab.path === item.path)) return
        return { id: genId('file:'), kind: 'file', ownerId, path: item.path }
      }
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
      isChatScope(key)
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
    if (typeof item.kind === 'string' && isFeatureKey(item.kind) && record(item.data)) {
      const registration = features.registry.store
          .getState()
          .registrations.find((r) => featureKey(r.feature.id) === item.kind),
        spec = registration?.feature.sidePanelTab
      if (
        !registration ||
        !spec?.persist ||
        !supportsSidePanel(spec.surfaces) ||
        restoredFeatureItems.get(item) === registration
      )
        return
      if (spec.singleton && store.getState().scopes.get(key)?.side.some((tab) => tab.kind === item.kind)) return
      try {
        const data = spec.persist.restore(
          item.data,
          isChatScope(key) ? { sessionId: ownerId } : undefined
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
  function toggleFlag(key: string | null, flag: 'treeOpen' | 'reviewTreeOpen') {
    if (key) patchScope(key, { [flag]: !(store.getState().scopes.get(key)?.[flag] ?? false) })
  }
  function restoreScope(key: string) {
    if (restored.has(key)) return
    restored.add(key)
    const original = raw.get(key)
    if (!store.getState().scopes.has(key)) writeScope(key, scopeAt(key))
    if (!original) return
    // 文件目录树与变更文件树默认均收起，仅显式记录为 true 时恢复展开。
    patchScope(key, {
      treeOpen: original.fileTreeOpen === true,
      reviewTreeOpen: original.reviewTreeOpen === true,
      review: normalizeReviewSelection(original.review)
    })
    withRevealSuppressed(() => {
      const source = Array.isArray(original.tabs) ? original.tabs : []
      const selected = source[typeof original.activeIndex === 'number' ? original.activeIndex : 0]
      for (const item of source) {
        const tab = restoreItem(key, item, true)
        if (!tab) {
          if (item === selected && record(item) && typeof item.kind === 'string' && isFeatureKey(item.kind) &&
            !features.registry.store.getState().registrations.some(r => featureKey(r.feature.id) === item.kind))
            deferredSelection.set(key, item)
          continue
        }
        snapshotTabIds.set(item, tab.id)
        add(key, tab)
        if (item === selected) patchScope(key, { sideActive: tab.id })
      }
    })
  }
  /** 主列停在哪个功能的页面上；不是功能页时为 undefined。 */
  function pageFeature() {
    const { page } = navigation.store.getState()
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
    if (!hosted()) app.chatNavigation.openSession(parent(ownerId))
  }
  function mainSessionId() {
    const view = hosted()
    return view ? view.session : app.workspace.store.getState().currentSessionId
  }
  function sync() {
    if (lifetime.disposed) return
    if (transferring || syncing) {
      dirty = true
      return
    }
    syncing = true
    try {
      do {
        dirty = false
        const { page, settings } = navigation.store.getState(),
          registry = features.registry.store.getState().registrations,
          feature = pageFeature(), view = feature?.view
        const hosting = hosted(), id = hosting ? hosting.session : app.workspace.store.getState().currentSessionId
        if (id !== store.getState().mainSessionId) store.setState({ mainSessionId: id })
        // 托管会话的视图此刻没有会话、又声明了 `sidePanel` 时，右栏按功能页自己的来（作用域 `feature:<id>`），
        // 例如主动助理的建议还没有会话，卡片上的链接仍能在右栏浏览器打开；有会话时右栏跟着会话。
        const host = hosting && (hosting.session || !view?.sidePanel) ? hosting : undefined
        const key = host || page.kind === 'chat'
          ? id ? chatScopeKey(id) : null
          : feature && view?.sidePanel ? featureKey(feature.id) : null
        if (key !== store.getState().scopeKey) {
          store.setState({ scopeKey: key, fullView: null, dragging: null, closePrompt: [] })
          answerFileClose?.('cancel')
        }
        const session = id ? app.workspace.getSession(id) : undefined
        // 等应用整体 ready 再恢复面板作用域，避免启动阶段在 phase='starting' 时提前挂载需要宿主会话的插件标签；
        // 归档会话只读预览也不恢复活跃面板标签，取消归档后再正常恢复。
        if (
          key &&
          app.workspace.store.getState().ready &&
          app.store.getState().phase === 'ready' &&
          !(isChatScope(key) && session?.archived)
        )
          restoreScope(key)
        // 远程设备上的会话没有右栏：文件、Git、本轮改动、终端、浏览器都是本机的（lib/session-location.ts）
        const remote = onRemoteDevice(session)
        const local =
          !remote &&
          !!session &&
          !session.archived &&
          !!resolveSessionWorkspace(session, [...app.workspace.store.getState().projects]).cwd &&
          (!!host || page.kind === 'chat')
        const available =
          !settings &&
          !remote &&
          !!key &&
          (!!host || view?.sidePanel !== 'browser' ||
            [...app.browserRuntime.store.getState().tabs.values()].some(
              (tab) => scopeFor(tab.sessionId) === key
            )) &&
          !(!host && view?.sidePanelVisible && !view.sidePanelVisible())
        if (available !== store.getState().available || local !== store.getState().localAvailable)
          store.setState({ available, localAvailable: local })
        for (const tab of app.browserRuntime.store.getState().tabs.values()) {
          const opener = tab.openerId ? find(tab.openerId) : undefined
          add(scopeFor(tab.sessionId), { id: tab.id, kind: 'browser', ownerId: tab.sessionId }, false, opener?.tab.id)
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
          for (const tab of scope.side) {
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
        if (!host && feature && view?.sidePanel === 'tab' && key && !initializedFeatures.has(key)) {
          initializedFeatures.add(key)
          if (!raw.has(key)) openFeature(feature.id)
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
          const previousIds = new Set(previous.side.map(tab => tab.id))
          const side = [...previous.side.map(migrateTab), ...target.side.filter(tab => !previousIds.has(tab.id))]
          scopes.set(newKey, { ...previous, side })
          scopes.delete(oldKey)
          store.setState({ scopes })
          savedOpen.delete(newKey)
          // 未迁移的原版标签快照也随主会话接替，不能留在即将归档的旧作用域。
          const snapshot = raw.get(oldKey)
          if (snapshot) {
            const pending = deferredSelection.get(oldKey)
            if (pending) deferredSelection.set(newKey, pending)
            deferredSelection.delete(oldKey)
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
    if (f.key === store.getState().scopeKey && store.getState().fullView !== 'main') activate(id)
    else {
      deferredSelection.delete(f.key)
      setOpen(f.key, true, id)
    }
  }
  /**
   * agent 开新页只让侧栏跟上当前标签，不展开、不改焦点。
   * 侧栏收着时，用户之后展开看到的就是 agent 刚开的那个；侧栏已由用户展开时，标签切过去，
   * 焦点留在用户当前所在的位置（不走 activate：它会把焦点交给右栏、把用户从主视图切走）。
   */
  function followResource(id: string) {
    if (suppressReveal || syncing) return
    const f = find(id)
    if (!f || f.scope.sideActive === id) return
    deferredSelection.delete(f.key)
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
      for (const r of before.registrations)
        if (!state.registrations.includes(r)) {
          const kind = featureKey(r.feature.id)
          for (const value of raw.values()) {
            if (Array.isArray(value.tabs))
              value.tabs = value.tabs.filter((tab) => !record(tab) || tab.kind !== kind)
          }
          for (const [key, scope] of store.getState().scopes)
            if (key === kind) {
              for (const tab of scope.side)
                if (tab.kind === 'browser') app.browserRuntime.closeTab(tab.id)
              raw.delete(key)
              deferredSelection.delete(key)
              restored.delete(key)
              const scopes = new Map(store.getState().scopes)
              scopes.delete(key)
              store.setState({ scopes })
              savedOpen.delete(key)
            }
        }
      sync()
      // 只在注册集合变化时补回新插件的快照，避免 invalidate() 反复扫描所有会话。
      if (state.registrations === before.registrations) return
      const added = new Set(state.registrations.filter(r => !before.registrations.includes(r)).map(r => featureKey(r.feature.id)))
      if (!added.size) return
      for (const [key, original] of raw) {
        if (!restored.has(key) || !Array.isArray(original.tabs)) continue
        for (const [index, item] of original.tabs.entries()) {
          if (!record(item) || typeof item.kind !== 'string' || !isFeatureKey(item.kind) || !added.has(item.kind)) continue
          const selected = deferredSelection.get(key) === item
          if (selected) deferredSelection.delete(key)
          const tab = restoreItem(key, item, true)
          const scope = store.getState().scopes.get(key)
          if (!tab || !scope) continue
          snapshotTabIds.set(item, tab.id)
          const side = [...scope.side]
          side.splice(snapshotSlot(original.tabs, index, side), 0, tab)
          patchScope(key, { side, sideActive: selected ? tab.id : scope.sideActive ?? tab.id })
        }
      }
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
      removeNow([tab.id], false)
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
    const scope = store.getState().scopes.get(key) ?? empty()
    // 链接共用一个预览槽；文件树/菜单入口把槽固定。
    const same = scope.side.find(t => t.kind === 'file' && sameFile(t.path, path))
    if (same?.kind === 'file') path = same.path
    // 槽里的改动先写完再换；写不了的留在原标签，另开一个
    const slot = same ?? scope.side.find(t => t.kind === 'file' && (preview ? t.preview && !needsAnswer(t.id) : t.path === ''))
    if (!same && slot?.kind === 'file' && unsavedFile([slot.id])) {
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
    const unsaved = sameFile(currentTab.path, path) ? undefined : unsavedFile([id])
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
    const scope = store.getState().scopes.get(key) ?? empty(),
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
      for (let item = closed.get(key)?.pop(); item; item = closed.get(key)?.pop()) {
        const tab = restoreItem(key, item.tab)
        // 已经重新打开过的（文件、单例）恢复不出标签，接着恢复再前一个
        if (!tab) continue
        removeNow([tab.id], false)
        add(key, tab)
        // 成组关闭后数组已经缩短，先找仍在场的右邻居；直接用旧下标会把后重开的标签插错位置。
        const { side } = current(),
          before = item.rightIds.find(id => side.some(other => other.id === id)) ?? side[item.index]?.id
        return before === tab.id ? activate(tab.id) : move(tab.id, before)
      }
      return false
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
      if (view().tabs) close(current().side.flatMap((tab) => tab.id === from ? [] : [tab.id]))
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
    close,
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
      removeNow([id], true)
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
    answerFileClose: (answer: FileCloseAnswer) => answerFileClose?.(answer),
    openFile, updateFile, renameFile, openReview,
    pinFile(id: string) { const f = find(id); if (f?.tab.kind === 'file') patchScope(f.key, { side: f.scope.side.map(t => t.id === id ? { ...f.tab, preview: undefined } : t) }) },
    toggleTree: (key = store.getState().scopeKey) => toggleFlag(key, 'treeOpen'),
    toggleReviewTree: (key = store.getState().scopeKey) => toggleFlag(key, 'reviewTreeOpen'),
    selectReview(key: string, review: ReviewSelection) { patchScope(key, { review }) },
    persist,
    dispose() {
      if (lifetime.disposed) return
      persist()
      lifetime.dispose()
      answerFileClose?.('cancel')
      app.browserRuntime.blockInteraction(false)
      store.setState({
        scopes: new Map(),
        closePrompt: [],
        dragging: null,
        available: false
      })
    }
  }
}
export type ReactPanels = ReturnType<typeof createPanels>
