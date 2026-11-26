import { preferencesIpc } from "@shared/ipc/preferences";
import type { PersistenceService } from "@/types/persistence";
import { callResult, hasDesktopBridge } from "@/lib/ipc";

/**
 * persistenceServiceElectron
 * 
 * 基于 Electron 主进程 preferences.json 文件原子读写的持久化服务实现。
 * 当在无 Electron 宿主环境（例如纯前端单元测试或浏览器开发环境）运行时，优雅降级为 localStorage。
 */
const NS = "ftai:";

export const persistenceServiceElectron: PersistenceService = {
  async get<T>(key: string, fallback: T, options?: { requireDesktopCommit?: boolean }): Promise<T> {
    if (hasDesktopBridge()) {
      const res = await callResult(preferencesIpc.get, { key, fallback });
      if (res.ok && res.data !== undefined) {
        // 偏好值的形状由调用方约定，主进程只负责原样存取
        return res.data as T;
      }
      // 要求宿主提交的值只认宿主这一份；宿主读取失败不能拿旧浏览器值覆盖它。
      if (options?.requireDesktopCommit && !res.ok) throw new Error("persistence_read_failed");
    }

    // 浏览器 / 单测环境降级
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(NS + key);
      if (raw === null) return fallback;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    }

    return fallback;
  },

  async set<T>(key: string, value: T, options?: { requireDesktopCommit?: boolean }): Promise<void> {
    if (hasDesktopBridge()) {
      const res = await callResult(preferencesIpc.set, { key, value,
        ...(options?.requireDesktopCommit ? { requireCommit: true } : {}),
      });
      if (res.ok) {
        return;
      }
      // 普通偏好继续原降级语义；必须落到宿主才算成功的写入（如功能开关）显式要求宿主确认。
      if (options?.requireDesktopCommit) throw new Error("persistence_write_failed");
    }

    // 浏览器 / 单测环境降级
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(NS + key, JSON.stringify(value));
    }
  },

  async remove(key: string): Promise<void> {
    if (hasDesktopBridge()) {
      const res = await callResult(preferencesIpc.remove, { key });
      if (res.ok) {
        return;
      }
    }

    // 浏览器 / 单测环境降级
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(NS + key);
    }
  },

  async keys(): Promise<string[]> {
    if (hasDesktopBridge()) {
      const res = await callResult(preferencesIpc.keys);
      if (res.ok) {
        return res.data;
      }
    }

    // 浏览器 / 单测环境降级
    if (typeof localStorage !== "undefined") {
      return Object.keys(localStorage)
        .filter((k) => k.startsWith(NS))
        .map((k) => k.slice(NS.length));
    }

    return [];
  },
};
