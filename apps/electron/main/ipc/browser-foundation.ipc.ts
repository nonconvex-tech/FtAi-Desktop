import { browserFoundationIpc } from "@shared/ipc/browser-foundation";
import { IpcError } from "@shared/ipc/result";
import type { BrowserFoundationManager } from "../browser/browser-foundation.js";
import { getBrowserFoundationManager } from "../browser/browser-runtime.js";
import { handle } from "./handle";

export function registerBrowserFoundationIpc(
  customFoundationManager?: BrowserFoundationManager
): void {
  const manager = customFoundationManager || getBrowserFoundationManager();

  /** 浏览器功能被关闭是预期状态，按错误码告知调用方；存储层的其余失败照常抛出并记录。 */
  const requireBrowserEnabled = () => {
    if (!manager.isBrowserEnabled()) throw new IpcError("browser_storage_feature_disabled");
  };

  handle(browserFoundationIpc.status, () => manager.getStatus());

  handle(browserFoundationIpc.diagnosticsExport, () => manager.exportDiagnostics());

  handle(browserFoundationIpc.storageGetOrCreateDefault, () => {
    requireBrowserEnabled();
    return manager.getStorageManager().prepareDefault().descriptor;
  });

  // 按公共 Browser Storage 契约清理默认 Electron Session；请求形状由 clearDefault 复核。
  handle(browserFoundationIpc.storageClearDefault, async (payload) => {
    requireBrowserEnabled();
    return await manager.getStorageManager().clearDefault(payload?.request);
  });
}
