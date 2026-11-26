import { createStore } from "zustand/vanilla";
import type { StorageCategoryUsage } from "@/services/storage-usage.service";
import type { FeaturePlugin, PluginMarket, PluginStorage } from "@/services/plugin-manager.service";
import { logger } from "@/lib/logger";

export interface StorageSettingsServices {
  measure(): Promise<StorageCategoryUsage[]>;
  /** 「功能与插件」页的一方功能，用来取功能的名称。 */
  features(): Promise<FeaturePlugin[]>;
  /** 各插件的缓存与数据：用户装的与已卸载留下的单列成行，已卸载留下的可以删。 */
  plugins(): Promise<PluginStorage[]>;
  removePluginData(name: string): Promise<void>;
  /** 插件市场的目录：已卸载的插件读不到包里的名称，从市场取（宿主缓存目录，不一定联网）。 */
  market(): Promise<PluginMarket>;
}

/** 设置页「存储空间」：进入页面或点刷新时统计一次，不缓存、不定时刷新（docs/features/storage-usage.md）。 */
export function createStorageSettings(services: StorageSettingsServices) {
  const store = createStore(() => ({
    loading: false,
    failed: false,
    /** 上一次统计的结果；刷新期间原地保留，没算过时为 null。 */
    usage: null as StorageCategoryUsage[] | null,
    features: [] as FeaturePlugin[],
    plugins: [] as PluginStorage[],
    /** 有已卸载的插件时读的市场目录；读不到为 null，这时显示包名。 */
    market: null as PluginMarket | null,
    /** 正在删除留下的数据的插件。 */
    removing: null as string | null,
  }));
  let disposed = false,
    revision = 0;
  async function refresh() {
    if (disposed) return;
    const token = ++revision;
    store.setState({ loading: true, failed: false });
    try {
      // 功能列表取不到时各功能的数据计入「其他」，插件的分项取不到时不列，都不让整页失败
      const [usage, features, plugins] = await Promise.all([
        services.measure(),
        services.features().catch((error: unknown) => {
          logger.warn("[react:storage-settings] feature list unavailable", error);
          return [];
        }),
        services.plugins().catch((error: unknown) => {
          logger.warn("[react:storage-settings] plugin storage unavailable", error);
          return [];
        }),
      ]);
      // 只有已卸载的插件要从市场取名称
      const market = plugins.some((plugin) => plugin.owner === "uninstalled")
        ? await services.market().catch((error: unknown) => {
            logger.warn("[react:storage-settings] plugin market unavailable", error);
            return null;
          })
        : null;
      if (!disposed && token === revision) store.setState({ usage, features, plugins, market });
    } catch (error) {
      logger.warn("[react:storage-settings] measure failed", error);
      if (!disposed && token === revision) store.setState({ failed: true });
    } finally {
      if (!disposed && token === revision) store.setState({ loading: false });
    }
  }
  /** 删掉一个已卸载插件留下的缓存与数据，之后重新统计；失败时抛出，由页面提示。 */
  async function removePluginData(name: string) {
    if (disposed || store.getState().removing) return;
    store.setState({ removing: name });
    try {
      await services.removePluginData(name);
    } finally {
      if (!disposed) store.setState({ removing: null });
      void refresh();
    }
  }
  return {
    store,
    refresh,
    removePluginData,
    dispose() {
      disposed = true;
      revision++;
    },
  };
}
