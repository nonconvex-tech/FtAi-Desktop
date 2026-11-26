import { appIpc, type AppAuthPolicy } from "@shared/ipc/app";
import { call } from "@/lib/ipc";

/** 应用级元信息与生命周期；失败按 call 抛错，非桌面环境的降级由调用方决定。 */
export const appService = {
  getVersion(): Promise<string> {
    return call(appIpc.getVersion);
  },
  getHomeDirectory(): Promise<string> {
    return call(appIpc.getHomeDirectory);
  },
  getAuthPolicy(): Promise<AppAuthPolicy> {
    return call(appIpc.getAuthPolicy);
  },
  /**
   * 真正退出整个应用（含托盘与宿主）。关主窗口会被主进程拦截成收进托盘，
   * 需要退出时必须走这里。
   */
  quit(): Promise<void> {
    return call(appIpc.quit);
  },
  /** 退出后重新启动整个应用，进行中的对话会随宿主停机而中断。 */
  relaunch(): Promise<void> {
    return call(appIpc.relaunch);
  },
};
