import { defineInvoke, type IpcContractGroup } from "./contract";

/**
 * 主窗口页面开的辅助小窗（见 packages/shared/aux-window.ts）。小窗与主窗口同一个渲染进程，
 * 窗口层级这类原生属性页面改不了，经这里请主进程改。只认主窗口发来的请求，只作用于它自己开的小窗；
 * name 是完整的窗口名（带 AUX_WINDOW_NAME_PREFIX），找不到对应的小窗时静默忽略。
 */
export const auxWindowIpc = {
  setAlwaysOnTop: defineInvoke<{ name: string; alwaysOnTop: boolean }>("aux-window:set-always-on-top"),
  /** 叫到最前并聚焦。页面里的 window.focus() 在 Electron 里只给焦点、不调整窗口层级，所以走主进程。 */
  focus: defineInvoke<{ name: string }>("aux-window:focus"),
} as const satisfies IpcContractGroup;
