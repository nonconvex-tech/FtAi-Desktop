import { hostIpc } from "@shared/ipc/host";
import { menuIpc } from "@shared/ipc/menu";
import { updaterIpc } from "@shared/ipc/updater";
import { call, subscribe, type UnlistenFn } from "@/lib/ipc";

/** 主进程自己的「更新与反馈」与安全模式的说明：界面只负责打开，内容由主进程的生命线页显示。 */
export const lifelineService = {
  /** 同原生菜单的「检查更新」：由主进程决定交回应用内的更新弹窗，还是打开它自己的「更新与反馈」。 */
  checkForUpdates(): Promise<void> {
    return call(menuIpc.checkForUpdates);
  },
  /** 告诉主进程应用内此刻能不能接菜单的「检查更新」。 */
  setUpdateCheckReady(ready: boolean): Promise<void> {
    return call(updaterIpc.setMenuCheckReady, ready);
  },
  /** 用户点了菜单的「检查更新」，由应用内接；只在报过能接之后才有。 */
  onUpdateCheck(handler: () => void): UnlistenFn {
    return subscribe(updaterIpc.menuCheck, handler);
  },
  /** 重新加载整个界面，后台服务与进行中的对话不受影响。 */
  reloadPage(): Promise<void> {
    window.location.reload();
    return Promise.resolve();
  },
  /** 把诊断日志存成文件，位置由用户选。 */
  exportDiagnostics(): Promise<void> {
    return call(menuIpc.exportDiagnostics);
  },
  /** 这次是不是以安全模式启动的。 */
  safeMode(): Promise<boolean> {
    return call(hostIpc.safeMode);
  },
  /** 打开安全模式的说明：停用了哪些功能、怎样恢复正常启动。 */
  showSafeMode(): Promise<void> {
    return call(hostIpc.showSafeMode);
  },
};

export type LifelineService = typeof lifelineService;
