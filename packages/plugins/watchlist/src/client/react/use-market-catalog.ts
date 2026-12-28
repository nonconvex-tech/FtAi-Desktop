import { useEffect, useSyncExternalStore } from "react";
import {
  marketCatalogOwner,
  type ResolvedMarketCatalog,
} from "../lib/market-catalog.ts";
import { useEnvironment, useRuntimeSelector } from "./context.tsx";
import { shallowEqual } from "./store-selector.ts";

/**
 * 当前主体与连接代际下的市场目录；首次加载完成前为 null（渲染加载态，不先闪静态名单里的北交所）。
 * 同一代内多个组件共用一次请求；换主体或重连会作废旧结果并重新加载。
 * 目录过期或上次加载失败时静默重拉，刷新时保留旧目录；轮询推进也会顺带触发过期检查。
 */
export function useMarketCatalog(): ResolvedMarketCatalog | null {
  const { marketCatalog, runtime } = useEnvironment();
  const ownership = useRuntimeSelector(
    (state) => ({
      account: state.account,
      generation: state.generation,
      connected: state.connected,
    }),
    shallowEqual,
  );
  const owner = marketCatalogOwner(
    ownership.connected,
    ownership.account,
    ownership.generation,
  );
  useEffect(() => {
    marketCatalog.revalidate(owner);
  }, [marketCatalog, owner]);
  // 轮询节拍推进（含手动刷新）时检查目录是否过期；不把 pollTick 放进渲染选择器，避免无关页面重绘。
  useEffect(() => {
    if (owner === null) return;
    let lastTick = runtime.getSnapshot().pollTick;
    return runtime.subscribe(() => {
      const snapshot = runtime.getSnapshot();
      if (snapshot.pollTick === lastTick) return;
      lastTick = snapshot.pollTick;
      marketCatalog.revalidate(owner);
    });
  }, [marketCatalog, runtime, owner]);
  return useSyncExternalStore(marketCatalog.subscribe, () =>
    marketCatalog.catalogFor(owner),
  );
}
