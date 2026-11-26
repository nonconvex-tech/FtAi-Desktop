import { defineInvoke, type IpcContractGroup } from "./contract";

/**
 * 系统剪贴板中渲染进程拿不到的部分。文本与 HTML 直接用 navigator.clipboard；
 * 复制自 Finder / 资源管理器的文件引用走 paste 事件的 clipboardData.files + getPathForFile。
 */
export const clipboardIpc = {
  /** 把剪贴板里的截图落盘为临时 PNG 并返回路径；没有图片时为空数组。 */
  readFiles: defineInvoke<void, string[]>("clipboard:read-files"),
} as const satisfies IpcContractGroup;
