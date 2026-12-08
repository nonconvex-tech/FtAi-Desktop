import { updaterIpc } from "@shared/ipc/updater";
import type { UpdaterManager } from "../updater/updater-manager";
import { NetworkCostManager } from "../network-cost-manager";
import { handle } from "./handle";

const networkCostManager = new NetworkCostManager();

/**
 * 注册自动更新相关的 IPC 路由，供渲染进程 useAppUpdater 调度。
 */
export function registerUpdaterIpc(updaterManager: UpdaterManager): void {
  // 检查更新不接受任何参数：更新源由主进程按后端决策决定，
  // 让渲染进程传参等于让它可以指定更新源。
  handle(updaterIpc.check, () => updaterManager.checkForUpdates());

  // 登录后推送身份与自动更新偏好，供下一次更新检查选择通道及空闲静默安装判定；只取认得的字段。
  handle(updaterIpc.setIdentity, (identity) => {
    const preference = identity?.channelPreference;
    updaterManager.setIdentity({
      isInternal: identity?.isInternal === true,
      channelPreference: preference === "stable" || preference === "beta" ? preference : "unset",
      autoDownload: typeof identity?.autoDownload === "boolean" ? identity.autoDownload : undefined,
    });
    return true;
  });

  handle(updaterIpc.download, () => updaterManager.downloadUpdate());

  // 安装更新并退出重启（先停 Rust 宿主再装），静默与重启参数沿用 UpdaterManager 的默认值
  handle(updaterIpc.install, async () => {
    await updaterManager.install();
    return true;
  });

  // 当前网络计费/热点状态（macOS NWPath isExpensive/isConstrained，Windows INetworkCostManager GetCost）
  handle(updaterIpc.getNetworkCostStatus, () => networkCostManager.getNetworkCostStatus());
}
