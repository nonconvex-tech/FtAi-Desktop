import { QueryClient, QueryObserver } from "@tanstack/query-core";
import { createStore } from "zustand/vanilla";
import type { PackMarket } from "@/services/plugin.service";
import type { fetchMarketplaceCatalog } from "@/services/plugin-marketplace.service";

/** 仅市场目录使用查询缓存；会话流和宿主目录仍由各自的订阅所有者管理。 */
export function createCapabilityMarket(
  fetchCatalog: typeof fetchMarketplaceCatalog,
) {
  const client = new QueryClient();
  const store = createStore(() => ({
    catalog: undefined as PackMarket | undefined,
    loading: false,
    fetching: false,
    error: null as unknown,
  }));
  let disposed = false,
    // undefined 表示账户状态尚未完成首次恢复；null 表示已确认未登录（仍可加载公开官方能力包市场）。
    identity: string | null | undefined = undefined,
    active = false,
    forceRefresh = false,
    stop: (() => void) | undefined;
  let observer: QueryObserver<PackMarket> | undefined;
  function bind() {
    stop?.();
    stop = undefined;
    observer?.destroy();
    observer = undefined;
    if (disposed || !active || identity === undefined) {
      store.setState({
        catalog: undefined,
        loading: false,
        fetching: false,
        error: null,
      });
      return;
    }
    const current = new QueryObserver<PackMarket>(client, {
      queryKey: ["plugin-marketplace", identity ?? "__anonymous__"],
      queryFn: ({ signal }) => {
        const refresh = forceRefresh;
        forceRefresh = false;
        return fetchCatalog({ refresh, signal });
      },
      staleTime: 300_000,
      gcTime: 1_800_000,
      retry: 1,
      refetchOnWindowFocus: false,
    });
    observer = current;
    const publish = () => {
      if (!disposed && current === observer) {
        const value = current.getCurrentResult();
        store.setState({
          catalog: value.data,
          loading: value.isPending,
          fetching: value.isFetching,
          error: value.error,
        });
      }
    };
    stop = current.subscribe(publish);
    publish();
  }
  return {
    store,
    setIdentity(value: string | null) {
      if (disposed || identity === value) return;
      identity = value;
      // 登出/主体切换先撤旧观察器并清缓存；旧账号的请求即使不支持取消也不能再次发布。
      stop?.();
      stop = undefined;
      observer?.destroy();
      observer = undefined;
      client.clear();
      bind();
    },
    setActive(value: boolean) {
      if (!disposed && active !== value) {
        active = value;
        bind();
      }
    },
    /** 主动刷新或重试：`refresh = true` 时通知宿主绕过 5 分钟缓存并触发后台预装检查。 */
    retry(refresh = true) {
      if (disposed) return;
      forceRefresh = refresh;
      return observer?.refetch();
    },
    /** 本地能力包发生变化（含后台预装与自动更新）时同步重算市场条目状态，不强制绕过服务端目录缓存。 */
    invalidate() {
      if (disposed) return;
      forceRefresh = false;
      if (observer) {
        void observer.refetch();
      } else {
        void client.invalidateQueries({ queryKey: ["plugin-marketplace"] });
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stop?.();
      observer?.destroy();
      observer = undefined;
      client.clear();
    },
  };
}
