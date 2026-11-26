/**
 * 可选托管模型通道扩展的进程内注册表。
 *
 * 开源默认构建不安装托管模型插件，此处保持 `null`，登录后补充授权、模型设置托管行、
 * 远程服务器凭据共享与旧版导入报告扩展均自动隐藏；下游发行版可由独立插件在激活时注册、卸载时撤销。
 */
import { useEffect, useState } from "react";
import { createStore } from "zustand/vanilla";
import { useStore } from "zustand";
import type { ManagedModelExtension } from "@ftai/plugin-sdk-internal/app";

export const managedProviderRegistry = createStore(() => ({
  extension: null as ManagedModelExtension | null,
  /** 扩展注册、撤销或自身状态变更时递增，驱动订阅方重新评估。 */
  revision: 0,
}));

let unsubscribeExtension: (() => void) | null = null;

export function getManagedModelExtension(): ManagedModelExtension | null {
  return managedProviderRegistry.getState().extension;
}

export function registerManagedModelExtension(
  extension: ManagedModelExtension,
): () => void {
  unsubscribeExtension?.();
  unsubscribeExtension = extension.subscribe(() => {
    if (managedProviderRegistry.getState().extension === extension) {
      managedProviderRegistry.setState((state) => ({
        revision: state.revision + 1,
      }));
    }
  });
  managedProviderRegistry.setState((state) => ({
    extension,
    revision: state.revision + 1,
  }));
  return () => {
    if (managedProviderRegistry.getState().extension === extension) {
      unsubscribeExtension?.();
      unsubscribeExtension = null;
      managedProviderRegistry.setState((state) => ({
        extension: null,
        revision: state.revision + 1,
      }));
    }
  };
}

/** 订阅当前已注册的托管模型通道扩展（扩展自身状态变化也会触发重绘）。 */
export function useManagedModelExtension(): ManagedModelExtension | null {
  useStore(managedProviderRegistry, (state) => state.revision);
  return useStore(managedProviderRegistry, (state) => state.extension);
}

/** 仅用于不需要 React 的模块监听扩展注册或内部状态变更。 */
export function subscribeManagedModelExtension(
  listener: () => void,
): () => void {
  return managedProviderRegistry.subscribe((next, prev) => {
    if (next.revision !== prev.revision) listener();
  });
}

/** 订阅给定托管模型扩展的授权状态，便于组件内即时响应。 */
export function useManagedModelAuthorized(): boolean {
  const extension = useManagedModelExtension();
  const [authorized, setAuthorized] = useState(
    () => extension?.isAuthorized() ?? false,
  );
  useEffect(() => {
    if (!extension) {
      setAuthorized(false);
      return;
    }
    setAuthorized(extension.isAuthorized());
    return extension.subscribe(() => setAuthorized(extension.isAuthorized()));
  }, [extension]);
  return authorized;
}
