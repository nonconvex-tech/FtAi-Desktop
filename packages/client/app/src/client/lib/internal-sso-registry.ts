/**
 * 可选内部 SSO 适配器的进程内注册表。
 *
 * 开源默认构建不安装内部 SSO 插件，此处保持 `null`，账号设置、引导授权与数据源页自动隐藏企业 SSO 区块；
 * 下游发行版可由独立插件在激活时注册、卸载时撤销。
 */
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import type { InternalSsoAdapter } from "@ftai/plugin-sdk-internal/app";

export const internalSsoRegistry = createStore(() => ({
  adapter: null as InternalSsoAdapter | null,
}));

export function getInternalSso(): InternalSsoAdapter | null {
  return internalSsoRegistry.getState().adapter;
}

export function registerInternalSso(adapter: InternalSsoAdapter): () => void {
  internalSsoRegistry.setState({ adapter });
  return () => {
    if (internalSsoRegistry.getState().adapter === adapter) {
      internalSsoRegistry.setState({ adapter: null });
    }
  };
}

export function useInternalSsoAvailable(): boolean {
  return useStore(internalSsoRegistry, (state) => state.adapter !== null);
}

export function getInternalNetworkTestUrl(): string | null {
  return internalSsoRegistry.getState().adapter?.defaultNetworkTestUrl ?? null;
}

export function useInternalNetworkTestUrl(): string | null {
  return useStore(
    internalSsoRegistry,
    (state) => state.adapter?.defaultNetworkTestUrl ?? null,
  );
}

export function useInternalSsoAccountSection():
  | NonNullable<InternalSsoAdapter["AccountSection"]>
  | null {
  return useStore(
    internalSsoRegistry,
    (state) => state.adapter?.AccountSection ?? null,
  );
}
