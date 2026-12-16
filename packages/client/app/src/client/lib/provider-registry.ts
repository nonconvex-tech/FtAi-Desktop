/**
 * 插件提供方的进程内注册表工厂：同 id 注册即替换，卸载时按引用撤销（不会误删后来同 id 的替换者）。
 */
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";

export function createProviderRegistry<T extends { id: string }>() {
  const store = createStore(() => ({ providers: [] as readonly T[] }));

  function register(provider: T): () => void {
    store.setState((state) => ({
      providers: [...state.providers.filter((entry) => entry.id !== provider.id), provider],
    }));
    return () => {
      store.setState((state) => ({
        providers: state.providers.filter((entry) => entry !== provider),
      }));
    };
  }

  function useProviders(): readonly T[] {
    return useStore(store, (state) => state.providers);
  }

  return { store, register, useProviders };
}
