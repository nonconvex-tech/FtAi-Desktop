import {
  updaterIpc,
  type UpdaterHostWorkStatus,
  type UpdaterStealthStatus,
} from "@shared/ipc/updater";
import type { UpdaterManager } from "../updater/updater-manager";
import { NetworkCostManager } from "../network-cost-manager";
import { handle } from "./handle";

const networkCostManager = new NetworkCostManager();

export interface UpdaterIpcHooks {
  /** 查询 Rust 宿主活跃状态，用于更新前的任务保护。 */
  getHostWorkStatus?: () => Promise<UpdaterHostWorkStatus>;
  /** 页面里有没有没保存的文件改动，供空闲静默重启判断。 */
  setUnsavedFiles?: (unsaved: boolean) => void;
  /** 页面此刻能不能接应用菜单的「检查更新」。 */
  setMenuCheckReady?: (ready: boolean) => void;
  /** 查询静默更新失败状态，用于跳过延迟直接提示重试。 */
  getStealthStatus?: () => UpdaterStealthStatus;
}

const DEFAULT_IDLE_STATUS: UpdaterHostWorkStatus = {
  idle: true,
  activeSessions: 0,
  activeTerminals: 0,
  pendingInteractions: 0,
  remoteControlConnected: false,
};

const DEFAULT_STEALTH_STATUS: UpdaterStealthStatus = {
  lastInstallFailedVersion: null,
  failedVersions: {},
};

/**
 * 注册自动更新相关的 IPC 路由，供渲染进程 useAppUpdater 调度。
 */
export function registerUpdaterIpc(
  updaterManager: UpdaterManager,
  hooks: UpdaterIpcHooks = {},
): void {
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

  handle(updaterIpc.setUnsavedFiles, (unsaved) => { hooks.setUnsavedFiles?.(unsaved === true); });

  handle(updaterIpc.setMenuCheckReady, (ready) => { hooks.setMenuCheckReady?.(ready === true); });

  handle(updaterIpc.download, () => updaterManager.downloadUpdate());

  // 安装更新并退出重启（先停 Rust 宿主再装），静默与重启参数沿用 UpdaterManager 的默认值
  handle(updaterIpc.install, async () => {
    await updaterManager.install();
    return true;
  });

  // 当前网络计费/热点状态（macOS NWPath isExpensive/isConstrained，Windows INetworkCostManager GetCost）
  handle(updaterIpc.getNetworkCostStatus, () => networkCostManager.getNetworkCostStatus());

  // Rust 宿主活跃任务检测（点击「重启以更新」前的任务保护与「等待完成后重启」轮询）
  handle(updaterIpc.getHostWorkStatus, async () => {
    if (!hooks.getHostWorkStatus) return DEFAULT_IDLE_STATUS;
    return hooks.getHostWorkStatus();
  });

  // 静默更新失败状态摘要（供渲染层绕过延迟露面并展示「重启以重试更新」）
  handle(updaterIpc.getStealthStatus, () => {
    return hooks.getStealthStatus ? hooks.getStealthStatus() : DEFAULT_STEALTH_STATUS;
  });
}
