import { auxWindowIpc } from "@shared/ipc/aux-window";
import { call } from "@/lib/ipc";

/** 主窗口页面开的辅助小窗的原生属性（见 packages/shared/ipc/aux-window.ts）。 */
export const auxWindowService = {
  /** 置顶开关；name 是完整窗口名。小窗已关时主进程静默忽略。 */
  setAlwaysOnTop(name: string, alwaysOnTop: boolean): Promise<void> {
    return call(auxWindowIpc.setAlwaysOnTop, { name, alwaysOnTop });
  },
  /** 叫到最前并聚焦；小窗已关时主进程静默忽略。 */
  focus(name: string): Promise<void> {
    return call(auxWindowIpc.focus, { name });
  },
};
