import {
  updaterIpc,
  type NetworkCostStatus,
  type UpdateIdentity,
  type UpdaterCheckResult,
  type UpdaterDownloadProgress,
  type UpdaterHostWorkStatus,
  type UpdaterStealthStatus,
} from "@shared/ipc/updater";
import { call, subscribe, type UnlistenFn } from "@/lib/ipc";

/** 应用自动更新。更新源只由主进程按后端决策决定，这里不接受任何更新源参数；失败按 call 抛错。 */
export const updaterService = {
  /** 已是最新（含开发环境跳过检查）时 available 为 false，或直接返回 null。 */
  check(): Promise<UpdaterCheckResult | null> {
    return call(updaterIpc.check);
  },
  /** 把身份与通道偏好推给主进程，供下一次检查选择更新通道。 */
  setIdentity(identity: UpdateIdentity): Promise<boolean> {
    return call(updaterIpc.setIdentity, identity);
  },
  /** 告诉主进程有没有没保存的文件改动；有时不做空闲静默重启。 */
  setUnsavedFiles(unsaved: boolean): Promise<void> {
    return call(updaterIpc.setUnsavedFiles, unsaved);
  },
  /** 返回下载到本地的安装包路径；进度经 onDownloadProgress 推送。 */
  download(): Promise<string[]> {
    return call(updaterIpc.download);
  },
  /** 触发安装并退出重启；返回 true 只表示安装序列已启动。 */
  install(): Promise<boolean> {
    return call(updaterIpc.install);
  },
  getNetworkCostStatus(): Promise<NetworkCostStatus> {
    return call(updaterIpc.getNetworkCostStatus);
  },
  /** 查询宿主活跃任务状态，用于点击重启前的任务保护与等待空闲自动重启。 */
  getHostWorkStatus(): Promise<UpdaterHostWorkStatus> {
    return call(updaterIpc.getHostWorkStatus);
  },
  /** 读取静默更新失败状态，用于跳过延迟直接露出重试入口。 */
  getStealthStatus(): Promise<UpdaterStealthStatus> {
    return call(updaterIpc.getStealthStatus);
  },
  /** 更新事件流里只取下载进度，其余事件（检查中、可用、已下载等）由各自请求的返回值表达。 */
  onDownloadProgress(handler: (progress: UpdaterDownloadProgress) => void): UnlistenFn {
    return subscribe(updaterIpc.event, (event) => {
      if (event.type === "progress") handler(event.progress);
    });
  },
};
