import { QueryClient, QueryObserver } from "@tanstack/query-core";
import { createStore } from "zustand/vanilla";
import type { MarketplaceCatalog } from "@/types/plugin";
import type { fetchMarketplaceCatalog } from "@/services/plugin-marketplace.service";

/** 仅市场索引使用查询缓存；会话流和宿主目录仍由各自的订阅所有者管理。 */
export function createCapabilityMarket(
  fetchCatalog: typeof fetchMarketplaceCatalog,
) {
  const client = new QueryClient();
  const store = createStore(() => ({
    catalog: undefined as MarketplaceCatalog | null | undefined,
    loading: false,
    fetching: false,
    error: null as unknown,
  }));
  let disposed = false,
    // undefined 表示账户状态尚未完成首次恢复；null 表示已确认未登录（仍可加载公开官方能力包市场）。
    identity: string | null | undefined = undefined,
    active = false,
    stop: (() => void) | undefined;
  let observer: QueryObserver<MarketplaceCatalog | null> | undefined;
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
    const current = new QueryObserver<MarketplaceCatalog | null>(client, {
      queryKey: ["plugin-marketplace", identity ?? "__anonymous__"],
      queryFn: ({ signal }) => fetchCatalog({ signal }),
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
    retry() {
      return observer?.refetch();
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
