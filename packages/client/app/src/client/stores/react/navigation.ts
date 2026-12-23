import { createStore } from 'zustand/vanilla'
import { featureIdOf, featureKey, isFeatureKey } from '@/lib/feature-ids'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import { HOME, samePage, type Place } from '@/lib/shell-place'
import type { TrackingFeatureKey, TrackingService } from '@/services/tracking.service'
import type { ReactApplication } from './application'
import type { CapabilityLocation, CapabilityTab } from './capabilities'
import type { FeatureHost } from './feature-host'
import { createNavigationHistory, sameLocation, type ShellLocation } from './navigation-history'
import { coreSettingsAvailable } from './settings-pages'

/** 能力中心各 Tab 的 feature_key：技能沿用与 Web 端同名的 `skill_hub`。 */
const CAPABILITY_AREAS: Record<CapabilityTab, TrackingFeatureKey> = { plugins: 'plugins', packs: 'packs', skills: 'skill_hub', mcp: 'mcp' }

/**
 * 「当前在哪个页面」归这里：主列的页面与盖在上面的设置是同一个对象，所有导航都经 `go` 一次写下，
 * 订阅者看不到「关了旧页、还没打开新页」这样的中间态。
 * 功能宿主只管功能的注册与权限；功能撤掉后退回哪里也由这里决定。
 */
export function createNavigation(
  app: ReactApplication,
  features: FeatureHost,
  tracking?: Pick<TrackingService, 'trackFeatureEnter' | 'trackFeatureViewEnter'>,
) {
  const lifetime = createLifetime(error => logger.error('[react:navigation] cleanup failed', error))
  const store = createStore<Place>(() => ({ page: HOME, settings: null }))
  let settingsRevision = 0
  const active = () => !lifetime.disposed && !['failed', 'disposed'].includes(app.store.getState().phase)
  const coreSettings = (id: string) => coreSettingsAvailable(app, id)

  /** 换页的同时还要改页面里面的位置时，把它放进 `inside`：先改里面再换页，外面只看到一次变化。 */
  function go(next: Partial<Place>, inside?: () => void) {
    inside?.()
    const before = store.getState()
    const page = next.page && !samePage(next.page, before.page) ? next.page : before.page
    const settings = next.settings === undefined ? before.settings : next.settings
    if (page !== before.page || settings !== before.settings) store.setState({ page, settings })
  }

  function openHome() {
    if (active()) go({ page: HOME, settings: null })
  }
  function openAutomations() {
    if (active() && app.automations) go({ page: { kind: 'automations' }, settings: null })
  }
  function openCapabilities(location?: CapabilityLocation) {
    const { capabilities } = app
    if (active() && capabilities) go({ page: { kind: 'capabilities' }, settings: null }, () => { if (location) capabilities.navigate(location) })
  }
  function openView(id: string): boolean {
    if (!active() || !features.enterView(id)) return false
    go({ page: { kind: 'feature', id }, settings: null })
    return true
  }
  /** `id` 是核心设置页的 id 或功能 id；不指定时进账户（侧栏第一项），没有账户页的应用实例进常规。`detail` 直接打开那一页的子视图。 */
  function openSettings(id?: string, detail: string | null = null): boolean {
    if (!active()) return false
    const target = id ?? (coreSettings('account') ? 'account' : 'general')
    const page = coreSettings(target) ? target : features.settingsOf(target) ? featureKey(target) : null
    if (page === null) return false
    go({ settings: { page, detail, revision: ++settingsRevision } })
    return true
  }
  function closeSettings() {
    if (active()) go({ settings: null })
  }
  function setSettingsDetail(detail: string | null) {
    const { settings } = store.getState()
    if (active() && settings) go({ settings: { ...settings, detail } })
  }

  const viewHistory = (id: string) => features.registry.store.getState().registrations.find(({ feature }) => feature.id === id)?.feature.view?.history
  /** 主列停在的位置，不管设置盖没盖住它。 */
  function pageLocation(): ShellLocation | null {
    const { page } = store.getState()
    if (page.kind === 'capabilities') return { kind: 'capability', location: app.capabilities!.store.getState().location }
    if (page.kind === 'automations') return { kind: 'automations' }
    if (page.kind === 'feature') {
      const state = viewHistory(page.id)?.current()
      return { kind: 'feature', id: page.id, ...(state === undefined ? {} : { state }) }
    }
    const { currentSessionId: sessionId, previewArchivedId } = app.workspace.store.getState()
    return sessionId ? { kind: 'chat', sessionId, ...(previewArchivedId === sessionId ? { readOnlyArchived: true } : {}) } : null
  }
  function currentLocation(): ShellLocation | null {
    const { settings } = store.getState()
    return settings ? { kind: 'settings', id: settings.page, ...(settings.detail ? { detail: settings.detail } : {}) } : pageLocation()
  }
  const history = createNavigationHistory({
    current: currentLocation,
    valid(location) {
      switch (location.kind) {
        case 'automations': return !!app.automations
        case 'capability': return !!app.capabilities && app.capabilities.valid(location.location)
        case 'settings': return coreSettings(location.id) || !!features.settingsOf(featureIdOf(location.id))
        // 视图内部的位置由功能判断还在不在（如标签已关掉），失效时前进、后退跳过这条。
        case 'feature': return !!features.viewOf(location.id) && (location.state === undefined || (viewHistory(location.id)?.isRestorable(location.state) ?? true))
        case 'chat': {
          // 首个有效目录前不拿占位空列表判定目标已删除。
          if (!app.workspace.store.getState().ready) return true
          const session = app.workspace.getSession(location.sessionId)
          return !!session && (!session.archived || location.readOnlyArchived === true) && !session.ephemeralKind
        }
      }
    },
    apply(location) {
      // 目标就是设置底下的那一页：它没有离开过，关掉设置就到，不重新打开（功能的 onOpen 会清掉页内的选中）。
      const underneath = store.getState().settings && pageLocation()
      if (underneath && sameLocation(underneath, location)) return closeSettings()
      switch (location.kind) {
        case 'automations': openAutomations(); break
        case 'capability': openCapabilities(location.location); break
        case 'settings': openSettings(coreSettings(location.id) ? location.id : featureIdOf(location.id), location.detail); break
        case 'chat': app.chatNavigation.openSession(location.sessionId, { readOnlyArchived: location.readOnlyArchived === true }); break
        // 先打开视图（onOpen 可能复位二级状态），再切到记下的内部位置。
        case 'feature': if (openView(location.id) && location.state !== undefined) viewHistory(location.id)?.restore(location.state)
      }
    },
  })
  lifetime.add(() => history.dispose())
  lifetime.add(store.subscribe(() => history.changed()))
  if (app.capabilities) lifetime.add(app.capabilities.store.subscribe(() => history.changed()))
  lifetime.add(app.workspace.store.subscribe(() => history.changed()))
  // 功能视图内部位置变化时插件调用 invalidate，注册表的 revision 随之变化，这里重读 current() 记历史。
  lifetime.add(features.registry.store.subscribe(() => history.changed()))
  lifetime.add(features.store.subscribe(() => {
    // 撤权或卸载：停着的功能页退回首页，开着的功能设置退回常规，一次写下。重新获权不会自动恢复旧页面。
    const { page, settings } = store.getState()
    const lostView = page.kind === 'feature' && !features.viewOf(page.id)
    const lostSettings = !!settings && isFeatureKey(settings.page) && !coreSettings(settings.page) && !features.settingsOf(featureIdOf(settings.page))
    if (lostView || lostSettings) go({ ...(lostView ? { page: HOME } : {}), ...(lostSettings ? { settings: { ...settings, page: 'general', detail: null } } : {}) })
    history.changed()
  }))

  // feature.enter：按主列停在的页面报，导航、后退前进与深链接同一口径；设置盖在上面不算离开，启动时所在的对话页不计。
  if (tracking) {
    const area = () => {
      const { page } = store.getState()
      if (page.kind === 'feature') return featureKey(page.id)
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
    openHome, openAutomations, openCapabilities, openView, openSettings, closeSettings, setSettingsDetail,
    /**
     * 功能设置页（「功能与插件」里那一行的详情、直达的 `feature:<id>`）的页内返回：回这个插件的功能页或「功能与插件」列表。
     * 上一步就是其中之一时沿历史退回去，与窗口栏的后退同一步；否则去列表并替换掉当前这一条。两种走法都不把这一页留在
     * 后退路径上，页内返回与窗口栏的后退怎么交替点都只往回走，不会来回跳。
     * 不看设置底下盖着哪一页：历史退回设置页时只盖上设置，底下留着的可能是之后才去的功能页。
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
      store.setState({ page: HOME, settings: null })
    },
  }
}
export type ReactNavigation = ReturnType<typeof createNavigation>
