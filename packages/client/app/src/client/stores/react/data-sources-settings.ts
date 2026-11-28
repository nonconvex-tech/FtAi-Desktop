import { createStore } from "zustand/vanilla";
import type * as Data from "@/services/data-sources.service";
import type {
  DataSourceEnablement,
  DataSourceMarketEntry,
} from "@/services/data-sources.service";
import type * as Credentials from "@/services/data-source-credentials.service";
import type { AccountSnapshot } from "@/services/auth.service";
import type { TrackingService } from "@/services/tracking.service";
import type { ReactComposer } from "./composer";
import type { ReactPersonalSettings } from "./personal-settings";
import { logger } from "@/lib/logger";

export type DataSourcesSettingsTracking = Pick<
  TrackingService,
  | "trackDataSourceInstall"
  | "trackDataSourceUninstall"
  | "trackDataSourceToggle"
>;

export interface DataSourcesSettingsServices {
  data: Pick<
    typeof Data,
    | "getDataSourceMarket"
    | "installDataSource"
    | "uninstallDataSource"
    | "setDataSourceEnabled"
    | "setDataSourceCategoryEnabled"
    | "onDataSourcesChanged"
  >;
  credentials: {
    status: typeof Credentials.getDataSourceCredentialsStatus;
    set: typeof Credentials.setDataSourceCredentials;
    clear: typeof Credentials.clearDataSourceCredentials;
  };
}
/** 市场目录：每个源的状态由宿主按本机装着的包算好。 */
interface MarketState {
  entries: DataSourceMarketEntry[];
  loading: boolean;
  failed: boolean;
}
const DEFAULT_ENABLEMENT: DataSourceEnablement = {
  enabled: true,
  disabledCategoryIds: [],
};
export function createDataSourcesSettings(
  services: DataSourcesSettingsServices,
  composer: ReactComposer,
  personal: ReactPersonalSettings | undefined,
  account: () => AccountSnapshot | null,
  tracking?: DataSourcesSettingsTracking,
) {
  const store = createStore(() => ({
    loaded: false,
    busy: new Set<string>(),
    error: "",
    configured: {} as Record<string, string[]>,
    /** 启停的本地翻转：提交队列排空并重读宿主之前，界面以它为准（宿主的事实在 composer）。 */
    enablement: {} as Record<string, DataSourceEnablement>,
    market: { entries: [], loading: false, failed: false } as MarketState,
    marketOpen: false,
  }));
  let disposed = false,
    generation = 0,
    marketRead = 0,
    enablementWrites = Promise.resolve(),
    enablementQueued = 0,
    initialized = false,
    /** 读过市场（设置页或市场弹窗打开过）：本机的源有变化时才跟着重读状态，没打开过就不去取目录。 */
    marketWanted = false,
    stopWatching: (() => void) | undefined;
  const valid = (token: number) => !disposed && generation === token;
  const sources = () =>
    composer.store
      .getState()
      .sources.filter(
        (source) => account()?.internal || source.visibility !== "internal",
      );
  function errorText(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
  /** 进行期间把 key 记为忙；失败原样抛出，由调用方决定怎么提示。 */
  async function track<T>(key: string, action: () => Promise<T>) {
    const token = generation;
    store.setState((state) => ({ busy: new Set([...state.busy, key]) }));
    try {
      return await action();
    } finally {
      if (valid(token))
        store.setState((state) => ({
          busy: new Set([...state.busy].filter((item) => item !== key)),
        }));
    }
  }
  async function run(key: string, action: () => Promise<void>) {
    if (disposed || store.getState().busy.has(key)) return false;
    const token = generation;
    store.setState({ error: "" });
    try {
      await track(key, action);
      return valid(token);
    } catch (error) {
      if (valid(token)) {
        logger.warn("[react:data-sources-settings] operation failed", error);
        store.setState({ error: errorText(error) });
      }
      return false;
    }
  }
  /** 界面显示的启停：提交中的取本地翻转，其余取宿主镜像。 */
  function enablementOf(id: string) {
    return (
      store.getState().enablement[id] ??
      composer.store.getState().enablement[id] ??
      DEFAULT_ENABLEMENT
    );
  }
  /**
   * 读市场目录：宿主缓存 5 分钟，`refresh` 时重取。刷新与失败都保留已有条目，弹窗只在还没有条目时显示加载；
   * 后发起的读取覆盖先发起的，换身份后的迟到结果丢弃。
   */
  async function loadMarket(refresh = false) {
    const token = generation,
      version = ++marketRead;
    if (disposed) return;
    marketWanted = true;
    store.setState((state) => ({
      market: { ...state.market, loading: true, failed: false },
    }));
    try {
      const market = await services.data.getDataSourceMarket(refresh);
      if (!valid(token) || version !== marketRead) return;
      store.setState({
        market: { entries: market.sources, loading: false, failed: false },
      });
    } catch (error) {
      if (!valid(token) || version !== marketRead) return;
      logger.warn("[react:data-sources-settings] market unavailable", error);
      store.setState((state) => ({
        market: { ...state.market, loading: false, failed: true },
      }));
    }
  }
  async function authorizeOrigin(origin: string, token: number) {
    if (!valid(token) || !personal || !account()?.internal) return;
    // 整表写前重读账号页可能已改过的名单；只授权明确经用户确认的真实 manifest origin。
    const origins = await personal.fetchOrigins();
    if (!origins || !valid(token)) return;
    if (!origins.includes(origin))
      await personal.setOrigins([...origins, origin]);
    else personal.store.setState({ origins });
  }
  /** 安装或更新一个市场条目并按需授权它的 SSO origin；失败抛出，忙碌标记由调用方给。 */
  async function installEntry(
    entry: DataSourceMarketEntry,
    approved: string[],
    token: number,
  ) {
    const action = entry.status === "updateAvailable" ? "update" : "install";
    await services.data.installDataSource(entry.id);
    tracking?.trackDataSourceInstall(entry.id, action);
    if (!valid(token)) return;
    await composer.refresh();
    if (!valid(token)) return;
    void loadMarket();
    const installed = sources().find((source) => source.id === entry.id),
      origin =
        installed?.auth.type === "enterpriseSso"
          ? installed.auth.origin
          : undefined;
    if (origin && approved.includes(origin))
      await authorizeOrigin(origin, token);
  }
  /** 装宿主算出的目标版本；没有能装的版本（需更新应用、全部撤回）时不装。 */
  async function install(entry: DataSourceMarketEntry, approved: string[] = []) {
    if (!entry.targetVersion) return false;
    const token = generation;
    return run(`source:${entry.id}`, () =>
      installEntry(entry, approved, token),
    );
  }
  async function credentialStatus(id: string) {
    const token = generation;
    try {
      const status = await services.credentials.status(id);
      if (valid(token) && sources().some((source) => source.id === id))
        store.setState((state) => ({
          configured: { ...state.configured, [id]: status.configuredFields },
        }));
    } catch (error) {
      if (valid(token))
        logger.warn(
          "[react:data-sources-settings] credential status unavailable",
          error,
        );
    }
  }
  return {
    store,
    services,
    sources,
    enablementOf,
    loadMarket,
    install,
    credentialStatus,
    /**
     * 订阅本机数据源的变化：预装与自动更新由宿主在后台做，
     * 已装的源由 composer 自己重读，这里只在读过市场时重读每个源的状态（可更新、已安装）。
     */
    connect() {
      if (initialized || disposed) return;
      initialized = true;
      stopWatching = services.data.onDataSourcesChanged(() => {
        if (marketWanted) void loadMarket();
      });
    },
    /** 重读已装的源与市场目录；`force` 时市场不用宿主的缓存（设置页的「刷新」）。 */
    async refresh(force = false) {
      const token = generation;
      await Promise.all([composer.refresh(), loadMarket(force)]);
      if (valid(token)) store.setState({ loaded: true });
    },
    /**
     * 启停一个源或它的一级分类：先翻转本地值让开关立即响应，再按点击顺序逐个提交（保存中开关
     * 不禁用）。某次提交失败只退回这一次的翻转；队列排空后
     * 重读宿主目录、丢掉本地值，以宿主的完整状态为准。返回这一次是否写入成功。
     */
    enabled(id: string, enabled: boolean, category?: string) {
      if (disposed) return Promise.resolve(false);
      const token = generation,
        previous = enablementOf(id),
        next = category
          ? {
              ...previous,
              disabledCategoryIds: enabled
                ? previous.disabledCategoryIds.filter((item) => item !== category)
                : [...new Set([...previous.disabledCategoryIds, category])],
            }
          : { ...previous, enabled };
      store.setState((state) => ({
        enablement: { ...state.enablement, [id]: next },
        error: "",
      }));
      enablementQueued++;
      const write = enablementWrites.then(async () => {
        if (!valid(token)) return false;
        try {
          if (category)
            await services.data.setDataSourceCategoryEnabled(
              id,
              category,
              enabled,
            );
          else await services.data.setDataSourceEnabled(id, enabled);
          tracking?.trackDataSourceToggle(id, enabled, category);
          return valid(token);
        } catch (error) {
          if (!valid(token)) return false;
          logger.warn("[react:data-sources-settings] operation failed", error);
          // 之后又点过同一个源时保留更新的翻转，只有本次仍是最新值才退回。
          store.setState((state) =>
            state.enablement[id] === next
              ? {
                  enablement: { ...state.enablement, [id]: previous },
                  error: errorText(error),
                }
              : { error: errorText(error) },
          );
          return false;
        }
      });
      enablementWrites = write
        .then(async () => {
          if (--enablementQueued || !valid(token)) return;
          await composer.refresh();
          if (valid(token) && !enablementQueued)
            store.setState({ enablement: {} });
        })
        .catch(() => {});
      return write;
    },
    uninstall(id: string) {
      const token = generation;
      return run(`source:${id}`, async () => {
        await services.data.uninstallDataSource(id);
        tracking?.trackDataSourceUninstall(id);
        if (!valid(token)) return;
        store.setState((state) => {
          const configured = { ...state.configured };
          delete configured[id];
          return { configured };
        });
        await composer.refresh();
        if (valid(token)) void loadMarket();
      });
    },
    credentials(id: string, values: Record<string, string> | null) {
      const token = generation;
      return run(`credential:${id}`, async () => {
        const status = values
          ? await services.credentials.set(id, values)
          : await services.credentials.clear(id);
        if (valid(token))
          store.setState((state) => ({
            configured: { ...state.configured, [id]: status.configuredFields },
          }));
      });
    },
    /** 详情页的一键授权；失败抛出，由页面把原因写进服务地址行的说明。 */
    async authorizeOrigin(origin: string) {
      if (disposed || store.getState().busy.has("origin")) return;
      const token = generation;
      try {
        await track("origin", () => authorizeOrigin(origin, token));
      } catch (error) {
        if (valid(token)) {
          logger.warn("[react:data-sources-settings] authorizing origin failed", error);
          throw error;
        }
      }
    },
    market(open: boolean) {
      if (disposed) return;
      store.setState({ marketOpen: open, error: "" });
      if (open) void loadMarket();
    },
    /** 已装的源在市场上有更新时给出市场条目（宿主算好的状态）。 */
    updateFor(id: string) {
      return store
        .getState()
        .market.entries.find(
          (entry) => entry.id === id && entry.status === "updateAvailable",
        );
    },
    accountChanged() {
      generation++;
      marketRead++;
      marketWanted = false;
      store.setState({
        busy: new Set(),
        configured: {},
        market: { entries: [], loading: false, failed: false },
        enablement: {},
        error: "",
        marketOpen: false,
      });
    },
    dispose() {
      disposed = true;
      generation++;
      marketRead++;
      stopWatching?.();
    },
  };
}
export type ReactDataSourcesSettings = ReturnType<
  typeof createDataSourcesSettings
>;
