import { hasDesktopBridge } from "@/lib/ipc";

export { isMac, isWindows } from "./platform-info";

/** 是否处于桌面端运行时（Electron 环境） */
export function isDesktopRuntime(): boolean {
  return hasDesktopBridge();
}
