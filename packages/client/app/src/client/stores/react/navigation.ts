import { createStore } from 'zustand/vanilla'
import { featureIdOf, featureKey, isFeatureKey } from '@/lib/feature-ids'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import { HOME, WORK_MODE, homeOf, inMode, samePage, type Page, type Place, type SettingsPlace } from '@/lib/shell-place'
import type { LayoutPreferencesService } from '@/services/layout-preferences.service'
import type { TrackingFeatureKey, TrackingService } from '@/services/tracking.service'
import type { ReactApplication } from './application'
import type { CapabilityLocation, CapabilityTab } from './capabilities'
import type { FeatureHost } from './feature-host'
import { createNavigationHistory, sameLocation, type PageLocation, type ShellLocation } from './navigation-history'
import { coreSettingsAvailable } from './settings-pages'

/** 能力中心各 Tab 的 feature_key：技能沿用与 Web 端同名的 `skill_hub`。 */
const CAPABILITY_AREAS: Record<CapabilityTab, TrackingFeatureKey> = { plugins: 'plugins', packs: 'packs', skills: 'skill_hub', mcp: 'mcp' }

/**
 * 「当前在哪个页面」归这里：主列的页面与盖在上面的设置是同一个对象，所有导航都经 `go` 一次写下，
 * 订阅者看不到「关了旧页、还没打开新页」这样的中间态。
 * 功能宿主只管功能的注册与权限；功能撤掉后退回哪里也由这里决定。
 *
 * 顶层模式也归这里：插件、定时任务与多数功能页留在当前模式里打开，本机会话只在「工作」模式里，所以打开它会切过去。
 */
export function createNavigation(
  app: ReactApplication,
  features: FeatureHost,
  tracking?: Pick<TrackingService, 'trackFeatureEnter' | 'trackFeatureViewEnter'>,
  preferences?: Pick<LayoutPreferencesService, 'readMode' | 'writeMode'>,
) {
  const lifetime = createLifetime(error => logger.error('[react:navigation] cleanup failed', error))
  const store = createStore<Place>(() => ({ mode: WORK_MODE, page: HOME, settings: null }))
  /** 离开每个模式时停在哪一页，切回来时恢复。 */
  const lastPages = new Map<string, Page>()
  /**
   * 等着切回去的模式，它一注册就切过去一次：上次退出时所在的（声明它的插件启动时才注册），或刚撤掉的（换组织时功能会撤掉
   * 再装回）。已经有过跳转，或用户在界面上动过（`stayInMode`），就不再等它，不能在用户用着的时候换掉界面。
   */
  let restoring: string | null = null
  try { restoring = preferences?.readMode?.() ?? null }
  catch (error) { logger.warn('[react:navigation] mode preference unavailable', error) }
  /** 正因为模式撤掉而退回「工作」：不是用户的选择，不写偏好。 */
  let lapsing = false
  let settingsRevision = 0
  const active = () => !lifetime.disposed && !['failed', 'disposed'].includes(app.store.getState().phase)
  const coreSettings = (id: string) => coreSettingsAvailable(app, id)

  /** 正在进行的跳转要停到的位置；没有跳转时为 null。 */
  let moving: Place | null = null
  const place = () => moving ?? store.getState()
  /** 停在主页面时，模式就是它所属的那个。 */
  function settled(next: Place): Place {
    const mode = next.page.kind === 'chat' ? WORK_MODE : next.page.kind === 'mode' ? next.page.id : next.mode
    return mode === next.mode ? next : { ...next, mode }
  }
  let depth = 0
  /**
   * 一次跳转。页面里面的位置（选会话、能力中心的页签、选中的任务）放在 `inside` 里一起改，返回 false 表示去不成、原地不动。
   * 途中又触发的跳转并进这一次。全部改完才写一次位置、记一次历史，外面看不到中间态，也不靠调用顺序避免多记。
   */
  function go(change: Partial<Place>, inside?: () => boolean | void): boolean {
    const outermost = !moving
    restoring = null
    depth++
    try {
      moving ??= store.getState()
      if (inside?.() === false) return false
      const page = change.page && !samePage(change.page, moving.page) ? change.page : moving.page
      const settings = change.settings === undefined ? moving.settings : change.settings
      const mode = change.mode ?? moving.mode
      if (page !== moving.page || settings !== moving.settings || mode !== moving.mode) moving = { mode, page, settings }
      if (outermost) {
        const next = settled(moving), before = store.getState()
        moving = null
        if (next.mode !== before.mode) {
          lastPages.set(before.mode, before.page)
          if (!lapsing) rememberMode(next.mode)
        }
        if (next !== before) store.setState(next)
      }
      return true
    } finally {
      if (outermost) moving = null
      if (--depth === 0) history.record()
    }
  }
  /** 页面里面的位置自己变了，或历史里的位置失效、恢复了；跳转途中的变化由那次跳转统一记。 */
  const moved = () => { if (depth === 0) history.record() }

  function rememberMode(mode: string) {
    try { preferences?.writeMode?.(mode) }
    catch (error) { logger.warn('[react:navigation] saving mode preference failed', error) }
  }
  /** 本机会话的主页面，只在「工作」模式里：从别的模式打开会话、新建对话都会切过来。 */
  function openHome(select?: () => boolean | void): boolean {
    return active() && go({ page: HOME, settings: null }, select)
  }
  /** 打开一个模式的主页面；`inside` 在页面通知过 onOpen 之后、位置写下之前调用。 */
  function openMode(mode: string, inside?: () => void): boolean {
    if (mode === WORK_MODE) return openHome(inside)
    return active() && go({ page: homeOf(mode), settings: null }, () => {
      if (!features.enterMode(mode)) return false
      inside?.()
    })
  }
  /** 这一页此刻还打得开。 */
  function pageThere(page: Page): boolean {
    if (page.kind === 'feature') return !!features.viewOf(page.id)
    return page.kind !== 'mode' || !!features.modeOf(page.id)
  }
  /** 切回一个模式时停在哪：离开它时的那一页，已经没有了就是它的主页面。 */
  function pageIn(mode: string): Page {
    const last = lastPages.get(mode)
    return last && pageThere(last) ? last : homeOf(mode)
  }
  /** 切换模式（切换器、快捷键）：各模式停在哪一页各自记着，切回来不算重新打开，不调用页面的 onOpen。设置开着时先关掉。 */
  function switchMode(mode: string): boolean {
    if (!active() || !features.modeIds().includes(mode)) return false
    if (mode === place().mode) return go({ settings: null })
    return lastPages.has(mode) ? go({ mode, page: pageIn(mode), settings: null }) : openMode(mode)
  }
  /** 切到左边或右边相邻的模式，到头了不动。 */
  function stepMode(direction: -1 | 1) {
    const ids = features.modeIds(), next = ids[ids.indexOf(place().mode) + direction]
    if (next !== undefined) switchMode(next)
  }
  /** 功能页在哪个模式里打开：入口没有限定，或限定里有当前模式时留在原地；否则去限定里第一个此刻有的模式。 */
  function modeForView(id: string): string {
    const view = features.viewOf(id)?.feature.view, modes = (view?.rail ?? view?.more)?.modes, here = place().mode
    return inMode(modes, here) ? here : features.modeIds().find(mode => inMode(modes, mode)) ?? here
  }
  function openAutomations(select?: () => void) {
    if (active() && app.automations) go({ page: { kind: 'automations' }, settings: null }, select)
  }
  function openCapabilities(location?: CapabilityLocation) {
    const { capabilities } = app
    if (active() && capabilities) go({ page: { kind: 'capabilities' }, settings: null }, () => { if (location) capabilities.navigate(location) })
  }
  function openView(id: string): boolean {
    return active() && go({ mode: modeForView(id), page: { kind: 'feature', id }, settings: null }, () => features.enterView(id))
  }
  /** `id` 是核心设置页的 id 或功能 id；不指定时进账户（侧栏第一项），没有账户页的应用实例进常规。`detail` 直接打开那一页的子视图。 */
  function openSettings(id?: string, detail: string | null = null): boolean {
    if (!active()) return false
    const target = id ?? (coreSettings('account') ? 'account' : 'general')
    const page = coreSettings(target) ? target : features.settingsOf(target) ? featureKey(target) : null
    if (page === null) return false
    return go({ settings: settingsPlace(page, detail) })
  }
  function closeSettings() {
    if (active()) go({ settings: null })
  }
  function setSettingsDetail(detail: string | null) {
    const { settings } = store.getState()
    if (active() && settings) go({ settings: { ...settings, detail } })
  }

  const viewHistory = (id: string) => features.registry.store.getState().registrations.find(({ feature }) => feature.id === id)?.feature.view?.history
  const modeHistory = (id: string) => features.modeOf(id)?.feature.mode.view.history
  /** 主列停在的位置，不管设置盖没盖住它。 */
  function pageLocation(): PageLocation | null {
    const { page, mode } = store.getState(), inside = mode === WORK_MODE ? {} : { mode }
    if (page.kind === 'capabilities') return { kind: 'capability', location: app.capabilities!.store.getState().location, ...inside }
    if (page.kind === 'automations') return { kind: 'automations', ...inside }
    if (page.kind === 'feature') {
      const state = viewHistory(page.id)?.current()
      return { kind: 'feature', id: page.id, ...(state === undefined ? {} : { state }), ...inside }
    }
    if (page.kind === 'mode') {
      const state = modeHistory(page.id)?.current()
      return { kind: 'mode', id: page.id, ...(state === undefined ? {} : { state }) }
    }
    const { currentSessionId: sessionId, previewArchivedId } = app.workspace.store.getState()
    return sessionId ? { kind: 'chat', sessionId, ...(previewArchivedId === sessionId ? { readOnlyArchived: true } : {}) } : null
  }
  function pageAvailable(page: PageLocation): boolean {
    if ('mode' in page && page.mode !== undefined && !features.modeOf(page.mode)) return false
    switch (page.kind) {
      case 'automations': return !!app.automations
      case 'capability': return !!app.capabilities && app.capabilities.valid(page.location)
      // 视图内部的位置由功能判断还在不在（如标签已关掉），失效时前进、后退跳过这条。
      case 'feature': return !!features.viewOf(page.id) && (page.state === undefined || (viewHistory(page.id)?.isRestorable(page.state) ?? true))
      case 'mode': return !!features.modeOf(page.id) && (page.state === undefined || (modeHistory(page.id)?.isRestorable(page.state) ?? true))
      case 'chat': {
        // 首个有效目录前不拿占位空列表判定目标已删除。
        if (!app.workspace.store.getState().ready) return true
        const session = app.workspace.getSession(page.sessionId)
        return !!session && (!session.archived || page.readOnlyArchived === true) && !session.ephemeralKind
      }
    }
  }
  /** 回到记下的那一页，连同它所在的模式与页面里面的位置；在一次跳转里调用。 */
  function restorePage(page: PageLocation) {
    // 先回到那个模式：下面打开的页面留在当前模式里
    if (page.kind !== 'chat' && page.kind !== 'mode') go({ mode: page.mode ?? WORK_MODE })
    switch (page.kind) {
      case 'automations': openAutomations(); break
      case 'capability': openCapabilities(page.location); break
      case 'chat': app.chatNavigation.openSession(page.sessionId, { readOnlyArchived: page.readOnlyArchived === true }); break
      // 先打开视图（onOpen 可能复位二级状态），再切到记下的内部位置。
      case 'feature': if (openView(page.id) && page.state !== undefined) viewHistory(page.id)?.restore(page.state); break
      case 'mode': if (openMode(page.id) && page.state !== undefined) modeHistory(page.id)?.restore(page.state)
    }
  }
  const settingsPlace = (page: string, detail: string | null): SettingsPlace => ({ page, detail, revision: ++settingsRevision })
  const history = createNavigationHistory({
    page: pageLocation,
    settings() {
      const { settings } = store.getState()
      return settings && { kind: 'settings', id: settings.page, ...(settings.detail ? { detail: settings.detail } : {}) }
    },
    valid: location => location.kind === 'settings' ? coreSettings(location.id) || !!features.settingsOf(featureIdOf(location.id)) : pageAvailable(location),
    apply(page, settings) {
      go({ settings: settings && settingsPlace(settings.id, settings.detail ?? null) }, () => {
        // 已经停在这一页：它没有离开过，只换盖在上面的设置，不重新打开（功能的 onOpen 会清掉页内的选中）。
        if (page && pageAvailable(page) && !sameLocation(page, pageLocation())) restorePage(page)
      })
    },
  })
  lifetime.add(() => history.dispose())
  if (app.capabilities) lifetime.add(app.capabilities.store.subscribe(moved))
  lifetime.add(app.workspace.store.subscribe(moved))
  // 功能视图内部位置变化时插件调用 invalidate，注册表的 revision 随之变化，这里重读 current() 记历史。
  lifetime.add(features.registry.store.subscribe(moved))
  lifetime.add(features.store.subscribe(() => {
    // 撤权或卸载：停着的功能页退回所在模式的主页面，模式没了退回「工作」里离开时的那一页，开着的功能设置退回常规，
    // 一次写下。重新获权不会自动恢复旧页面；模式马上又有了的会切回去，见 `restoring`。
    const { mode, page, settings } = store.getState()
    const lostMode = mode !== WORK_MODE && !features.modeOf(mode), nextMode = lostMode ? WORK_MODE : mode
    const view = page.kind === 'feature' ? features.viewOf(page.id)?.feature.view : undefined
    // 功能页只限在没了的那个模式里时，也不能留在「工作」模式里
    const lostView = page.kind === 'feature' && (!view || (lostMode && !inMode((view.rail ?? view.more)?.modes, nextMode)))
    const lostSettings = !!settings && isFeatureKey(settings.page) && !coreSettings(settings.page) && !features.settingsOf(featureIdOf(settings.page))
    if (lostMode || lostView || lostSettings) {
      lapsing = lostMode
      try {
        go({
          mode: nextMode,
          ...(lostView || page.kind === 'mode' && lostMode ? { page: lostMode ? pageIn(WORK_MODE) : homeOf(mode) } : {}),
          ...(lostSettings ? { settings: { ...settings, page: 'general', detail: null } } : {}),
        })
      } finally { lapsing = false }
      if (lostMode) restoring = mode
    } else {
      restoreMode()
      moved()
    }
  }))
  function restoreMode() {
    const mode = restoring, { settings } = store.getState()
    if (!mode || mode === WORK_MODE || !features.modeOf(mode)) return
    // 不是用户要去的：不在后退路径上留一条，盖在上面的设置也照旧开着
    history.replace(() => go({}, () => { if (switchMode(mode)) go({ settings }) }))
  }
  restoreMode()
  // 功能宿主要等主界面露出来才开始通知，模式在那之前就注册了：先切好，不让用户看到再换一次
  lifetime.add(features.registry.store.subscribe(restoreMode))

  // feature.enter：按主列停在的页面报，导航、后退前进与深链接同一口径；设置盖在上面不算离开，启动时所在的对话页不计。
  if (tracking) {
    const area = () => {
      const { page } = store.getState()
      if (page.kind === 'feature') return featureKey(page.id)
      if (page.kind === 'mode') return featureKey(features.modeOf(page.id)?.feature.id ?? page.id)
      if (page.kind === 'capabilities') return CAPABILITY_AREAS[app.capabilities!.store.getState().location.tab]
      return page.kind === 'automations' ? 'automations' : 'ai_chat'
    }
    let entered = area()
    const report = () => {
      const next = area()
      if (next === entered) return
      entered = next
      if (isFeatureKey(next)) tracking.trackFeatureViewEnter(featureIdOf(next))
      else tracking.trackFeatureEnter(next)
    }
    lifetime.add(store.subscribe(report))
    if (app.capabilities) lifetime.add(app.capabilities.store.subscribe(report))
  }

  /** 上一步满足 matches 时沿历史后退，否则用 fallback 替换当前这一条；两种走法都不把当前页留在后退路径上。 */
  function backOrReplace(matches: (previous: ShellLocation) => boolean, fallback: () => void) {
    const previous = history.previous()
    if (previous && matches(previous)) history.back()
    else history.replace(fallback)
  }
  return {
    store, history, active,
    openHome, openAutomations, openCapabilities, openView, openSettings, closeSettings, setSettingsDetail, openMode, switchMode, stepMode,
    /** 用户在界面上动过了，不再恢复上次的模式。 */
    stayInMode() { restoring = null },
    /**
     * 功能设置页（「功能与插件」里那一行的详情、直达的 `feature:<id>`）的页内返回：回这个插件的功能页或「功能与插件」列表。
     * 上一步就是其中之一时沿历史退回去，与窗口栏的后退同一步；否则去列表并替换掉当前这一条。两种走法都不把这一页留在
     * 后退路径上，页内返回与窗口栏的后退怎么交替点都只往回走，不会来回跳。
     */
    backFromFeatureSettings(featureIds: readonly string[]) {
      backOrReplace(previous =>
        (previous.kind === 'feature' && featureIds.includes(previous.id)) ||
        (previous.kind === 'settings' && previous.id === 'features' && previous.detail === undefined),
      () => openSettings('features'))
    },
    /**
     * 能力中心详情页与 MCP 编辑页的页内层级返回（方案 A：层级向上 + 历史防乒乓）：
     * 上一步正好就是目标父页（如从插件/能力包列表进入详情，或从能力包详情下钻到技能/MCP）时沿历史后退一步；
     * 跨区直达（如从「设置 · 存储空间」「功能与插件」详情或外部深链跳转）时以 replace 切到目标父页，
     * 不把详情页留在后退路径上，保证页内返回与窗口栏后退交替点击时不来回乒乓。
     */
    backFromCapabilityDetail(target: CapabilityLocation) {
      if (!active() || !app.capabilities) return
      backOrReplace(previous =>
        previous.kind === 'capability' &&
        previous.location.tab === target.tab &&
        previous.location.id === target.id &&
        previous.location.pack === target.pack &&
        previous.location.editor === target.editor,
      () => openCapabilities(target))
    },
    dispose() {
      lifetime.dispose()
      store.setState({ mode: WORK_MODE, page: HOME, settings: null })
    },
  }
}
export type ReactNavigation = ReturnType<typeof createNavigation>
