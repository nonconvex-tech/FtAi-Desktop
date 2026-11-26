import { auxWindowIpc } from "@shared/ipc/aux-window";
import { auxWindowsOf } from "../aux-windows";
import { handle } from "./handle";

/**
 * 辅助小窗的原生属性。按发请求的 webContents 找到它开的小窗：只有主窗口登记过，
 * 小窗自己或其他页面发来的请求找不到归属，静默忽略。
 */
export function registerAuxWindowIpc(): void {
  handle(auxWindowIpc.setAlwaysOnTop, ({ name, alwaysOnTop }, event) => {
    auxWindowsOf(event.sender)?.setAlwaysOnTop(name, alwaysOnTop === true);
  });
  handle(auxWindowIpc.focus, ({ name }, event) => {
    auxWindowsOf(event.sender)?.focus(name);
  });
}
