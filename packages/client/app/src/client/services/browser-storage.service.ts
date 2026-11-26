import type {
  BrowserStorageClearRequest,
  BrowserStorageClearResult,
  BrowserStorageDescriptor,
} from "@shared/browser/browser-storage";

export type BrowserStorageErrorCode =
  | "browser_storage_feature_disabled"
  | "browser_storage_invalid_id"
  | "browser_storage_random_unavailable"
  | "browser_storage_root_unavailable"
  | "browser_storage_unsafe_path"
  | "browser_storage_registry_invalid"
  | "browser_storage_registry_version_unsupported"
  | "browser_storage_registry_read_failed"
  | "browser_storage_registry_write_failed"
  | "browser_storage_lock_failed"
  | "browser_storage_clear_request_invalid"
  | "browser_storage_clear_failed"
  | "browser_storage_response_invalid";

export interface BrowserStorageError {
  code: BrowserStorageErrorCode;
  operation: string;
}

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
