import type {
  BrowserStorageClearRequest,
  BrowserStorageClearResult,
  BrowserStorageDescriptor,
} from "@shared/browser/browser-storage";

export interface BrowserStorageService {
  /** 首次调用创建默认 Storage，之后稳定恢复同一持久 Electron Session 身份。 */
  getOrCreateDefault(): Promise<BrowserStorageDescriptor>;
  /** 清除默认隔离 Session 中由用户选定的数据分类。 */
  clearDefault(request: BrowserStorageClearRequest): Promise<BrowserStorageClearResult>;
}

export type {
  BrowserStorageClearRequest,
  BrowserStorageClearResult,
  BrowserStorageDescriptor,
};
