import { defineInvoke, type IpcContractGroup } from "./contract";
import type { BrowserDiagnosticsSnapshot, BrowserFoundationStatus } from "../browser/browser-foundation";
import type {
  BrowserStorageClearRequest,
  BrowserStorageClearResult,
  BrowserStorageDescriptor,
} from "../browser/browser-storage";

/**
 * 内置浏览器底座：分层开关求值、生命周期诊断与默认隔离 Session。
 *
 * 浏览器功能被关闭时，存储两个通道以 `browser_storage_feature_disabled` 拒绝；
 * 状态通道则把 disabled / unavailable 作为结构化状态返回，不报错。
 */
export const browserFoundationIpc = {
  status: defineInvoke<void, BrowserFoundationStatus>("ftai_browser_foundation_status"),
  /** 只含有界的生命周期元数据，不含页面内容。 */
  diagnosticsExport: defineInvoke<void, BrowserDiagnosticsSnapshot>("ftai_browser_diagnostics_export"),
  storageGetOrCreateDefault: defineInvoke<void, BrowserStorageDescriptor>("ftai_browser_storage_get_or_create_default"),
  storageClearDefault: defineInvoke<{ request: BrowserStorageClearRequest }, BrowserStorageClearResult>(
    "ftai_browser_storage_clear_default",
  ),
} as const satisfies IpcContractGroup;
