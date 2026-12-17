import { createStore } from 'zustand/vanilla'
import type { BatchInstallOutcome, ManagedPlugin, FeaturePlugin, MarketInstallTarget, MarketPlugin, PluginManagerService, PluginMarket, PluginRegistry } from '@/services/plugin-manager.service'
import { PluginManagerError } from '@/services/plugin-manager.service'
import { pluginPackageName } from '@/lib/plugin-spec'
import type { TrackingService } from '@/services/tracking.service'

/**
 * 设置「功能与插件」页的一行：一方功能的开关是功能开关，插件常驻、只停工作部分；第三方插件的开关是
 * 插件开关，两半一起停用，入口与页面随之消失。两种行的详情都是开关在前、插件自己的设置页在后。
 */
export type FeatureRow = { kind: 'feature'; plugin: FeaturePlugin } | { kind: 'plugin'; plugin: ManagedPlugin }

export type PluginManagementTracking =Pick<TrackingService, 'trackFeatureToggle' | 'trackTsPluginInstall' | 'trackTsPluginToggle' | 'trackTsPluginUninstall'>

/**
 * 详情页的 README 取市场上哪个版本：装着的看装着的版本，没装的看要装的版本，
 * 没有能装的版本时看最新的；这个版本在市场上有 README 才返回它。
 */
export function readmeVersion(listing: MarketPlugin | undefined, installed: string | null | undefined): string | null {
  if (!listing) return null
  const wanted = installed ?? listing.targetVersion ?? listing.versions[0]?.version
  return listing.versions.find(version => version.version === wanted && version.hasReadme)?.version ?? null
}

/** 市场上能装的那个版本：宿主挑出的要装的版本（精确版本加完整性哈希），兼容本版本才算；没有时为 undefined。 */
function marketTarget(plugin: MarketPlugin): MarketInstallTarget | undefined {
  const target = plugin.versions.find(version => version.version === plugin.targetVersion && version.compatible)
  return target && { name: plugin.package, version: target.version, integrity: target.integrity }
}

/**
 * 「全部更新」要更新的插件：装着的第三方插件（含停用的）里，市场上有更新、更新的版本能装在本版本上的那些，按已安装列表的顺序。
 * 不看搜索词：按钮上的数字与实际更新的始终是同一批。
 */
export function updatablePlugins(plugins: readonly ManagedPlugin[], market: PluginMarket | null): MarketPlugin[] {
  return plugins.flatMap(plugin => {
    const listing = market?.plugins.find(item => item.package === plugin.name)
    return listing?.status === 'updateAvailable' && marketTarget(listing) ? [listing] : []
  })
}

/**
 * 管理列表在连上时、操作后与开关在别处变了时刷新；功能的实际出现/撤销由加载器与注册表驱动。
 * 插件市场的目录在打开「插件」Tab 时读，装卸之后重读一次：状态由宿主按本机装着的插件算，
 * 目录本身宿主缓存 5 分钟，只有用户点刷新才重取。
 */
export function createPluginManagement(service: PluginManagerService, tracking?: PluginManagementTracking) {
  const store = createStore(() => ({
    plugins: [] as ManagedPlugin[], features: [] as FeaturePlugin[],
    /**
     * 读列表失败的原因（页面据此显示整页的读取失败）与上一次装卸、启停失败的原因（调用方在操作结束后读来提示）分开记：
     * 操作失败不能让列表页以为没读到列表。
     */
    loaded: false, listError: null as unknown, error: null as unknown, operation: null as string | null,
    /** 「全部更新」（`operation` 为 `updateAll`）这一批的包名：这些行显示更新中，批量结束后清空。 */
    updatingPackages: new Set<string>() as ReadonlySet<string>,
    /** 正在切换的功能插件（功能页按插件各自禁用开关，与插件页的单一操作互不占用）。 */
    togglingFeatures: new Set<string>() as ReadonlySet<string>,
    /** 插件市场：还没读过时为 null；读失败时保留上一次的目录，`marketError` 记原因。 */
    market: null as PluginMarket | null,
    marketLoading: false, marketError: null as unknown,
    /** 插件下载源；没读到时为 null。 */
    registry: null as PluginRegistry | null,
  }))
  let disposed = false, connected = false, revision = 0, marketRevision = 0
  let unwatch: (() => void) | null = null
  async function refresh() {
    if (disposed) return
    const token = ++revision
    try {
      const [plugins, features] = await Promise.all([service.listPlugins(), service.listFeaturePlugins()])
      if (!disposed && token === revision) store.setState({ plugins, features, loaded: true, listError: null })
    } catch (error) {
      if (!disposed && token === revision) store.setState({ listError: error, loaded: true })
    }
  }
  /** 读市场目录；后发起的读取作废先发起的，旧的结果不覆盖新的。 */
  async function loadMarket(refreshCatalog = false) {
    if (disposed) return
    const token = ++marketRevision
    store.setState({ marketLoading: true, marketError: null })
    try {
      const market = await service.market(refreshCatalog)
      if (!disposed && token === marketRevision) store.setState({ market })
    } catch (error) {
      if (!disposed && token === marketRevision) store.setState({ marketError: error })
    } finally {
      if (!disposed && token === marketRevision) store.setState({ marketLoading: false })
    }
  }
  async function perform(key: string, action: () => Promise<void>, updating: ReadonlySet<string> = new Set()) {
    if (disposed || store.getState().operation) return false
    store.setState({ operation: key, updatingPackages: updating, error: null })
    try {
      // 写入断连可能已在宿主生效，不能自动补发；结束后先读列表，用户再明确决定是否重试。
      await action()
      return !disposed
    } catch (error) {
      if (!disposed) store.setState({ error })
      return false
    } finally {
      if (!disposed) {
        // 装卸改变了本机状态：市场读过的话一起重读（目录用宿主的缓存，不重取）
        await Promise.all([refresh(), store.getState().market ? loadMarket() : undefined])
        if (!disposed) store.setState({ operation: null, updatingPackages: new Set() })
      }
    }
  }
  return {
    store, refresh, loadMarket,
    connect() {
      if (disposed || connected) return
      connected = true
      // 订阅开始时宿主先推一次，就是第一次读；之后命令行、插件自己的入口（如远程控制的弹层）改了开关也重读，
      // 「功能与插件」页与功能页的开没开始终与宿主一致。插件清单换了（Agent 装卸的开发插件、隔离）同样重读
      unwatch = service.onListChanged(() => void refresh())
    },
    install(spec: string) {
      const name = pluginPackageName(spec)
      if (!name) {
        if (!disposed) store.setState({ error: new PluginManagerError('operationFailed', 'invalid plugin spec') })
        return Promise.resolve(false)
      }
      // 启用状态及升级后的进程替换由宿主保证，不在 UI 编排停用/重启/再启用。
      return perform(`install:${name}`, async () => {
        await service.installPlugin(spec)
        tracking?.trackTsPluginInstall(name, 'spec')
      })
    },
    /** 从市场安装或更新到宿主挑出的能装版本（精确版本加完整性哈希）；没有能装的版本时不做。 */
    installFromMarket(plugin: MarketPlugin) {
      const target = marketTarget(plugin)
      if (!target) return Promise.resolve(false)
      return perform(`install:${plugin.package}`, async () => {
        await service.installFromMarket(target.name, target.version, target.integrity)
        tracking?.trackTsPluginInstall(plugin.package, 'market')
      })
    },
    /**
     * 「全部更新」：把 {@link updatablePlugins} 一批交给宿主，与其他操作互斥。返回每项的成败（只给装上的记埋点）；没有要更新的、
     * 有别的操作在进行或宿主本身出错（原因在 `error`）时为 null。
     */
    async updateAllFromMarket(): Promise<BatchInstallOutcome | null> {
      const { plugins, market } = store.getState()
      const targets = updatablePlugins(plugins, market).flatMap(plugin => marketTarget(plugin) ?? [])
      if (!targets.length) return null
      let outcome = null as BatchInstallOutcome | null
      const done = await perform('updateAll', async () => {
        outcome = await service.installBatchFromMarket(targets)
        for (const name of outcome.succeeded) tracking?.trackTsPluginInstall(name, 'market')
      }, new Set(targets.map(target => target.name)))
      return done ? outcome : null
    },
    setEnabled: (name: string, enabled: boolean) => perform(`toggle:${name}`, async () => {
      await service.setPluginEnabled(name, enabled)
      tracking?.trackTsPluginToggle(name, enabled)
    }),
    /** 卸载；`removeData` 时连插件的数据一起删。成功时给出有没有目录没能删掉（正被占用），失败时为 null（错误在 `error`）。 */
    async remove(name: string, removeData = false) {
      let leftBehind = false
      const done = await perform(`remove:${name}`, async () => {
        leftBehind = (await service.removePlugin(name, { removeData })).leftBehind
        tracking?.trackTsPluginUninstall(name, removeData)
      })
      return done ? { leftBehind } : null
    },
    /** 插件在本机的缓存与数据（卸载确认与详情页用）；不进状态，调用方自己留着。 */
    storage: (name: string) => service.pluginStorage(name).then(items => items.find(item => item.name === name)),
    /**
     * 详情页的 README：市场上要显示的那个版本有 README 就取市场的；装着的插件市场上没有，或者取市场的失败了，读本机包里的。
     * 都没有时为 null。不进状态，调用方自己留着。
     */
    async readme(name: string): Promise<string | null> {
      const { market, plugins } = store.getState()
      const installed = plugins.find(plugin => plugin.name === name)
      const version = readmeVersion(market?.plugins.find(plugin => plugin.package === name), installed?.version)
      if (version) {
        try {
          return await service.marketReadme(name, version)
        } catch (error) {
          if (!installed) throw error
        }
      }
      return installed ? service.installedReadme(name) : null
    },
    /**
     * 按包名安装之前向源取发布信息（docs/plugins/capabilities.md「界面展示与商店外安装强提示」）；取不到时为 null，确认框
     * 照样出现，只是不列这几项。不进状态，调用方自己留着。
     */
    async inspect(name: string, version?: string) {
      try {
        return await service.inspect(name, version)
      } catch {
        return null
      }
    },
    /**
     * 向源查询包的发布与最新版本信息，失败时原样抛出（保留 `packageNotFound`、`registryUnreachable` 等稳定错误码），
     * 供「按包名安装」提交前预检使用。
     */
    inspectStrict(name: string, version?: string) {
      return service.inspect(name, version)
    },
    /** 读插件下载源；读不到时保持 null，设置页不显示这一行。 */
    async loadRegistry() {
      try {
        const registry = await service.registry()
        if (!disposed) store.setState({ registry })
      } catch {
        if (!disposed) store.setState({ registry: null })
      }
    },
    /** 换插件下载源；失败时抛出，由页面提示，显示的选择保持不变。 */
    async setRegistry(registry: PluginRegistry) {
      const next = await service.setRegistry(registry)
      if (!disposed) store.setState({ registry: next })
    },
    /**
     * 停用或启用整个功能插件；失败时抛出，由页面提示。
     * 不同插件可同时切换，同一插件切换中再点直接忽略；结束后重读列表，以宿主的实际状态为准。
     */
    async toggleFeature(plugin: FeaturePlugin, enabled: boolean) {
      if (disposed || store.getState().togglingFeatures.has(plugin.name)) return
      store.setState(state => ({ togglingFeatures: new Set([...state.togglingFeatures, plugin.name]) }))
      try {
        await service.setFeaturePluginEnabled(plugin.name, enabled)
        tracking?.trackFeatureToggle(plugin.name, enabled)
      } finally {
        if (!disposed) {
          store.setState(state => ({ togglingFeatures: new Set([...state.togglingFeatures].filter(name => name !== plugin.name)) }))
          await refresh()
        }
      }
    },
    dispose() { disposed = true; revision++; marketRevision++; unwatch?.(); unwatch = null },
  }
}
export type ReactPluginManagement = ReturnType<typeof createPluginManagement>
