import type { ErrorCategory } from "../errors/types";
import { defineEvent, defineInvoke, type IpcContractGroup } from "./contract";

/** 用户在设置里选择的更新通道；`unset` 表示跟随身份。 */
export type UpdateChannelPreference = "unset" | "stable" | "beta";

/**
 * 后端更新决策要求客户端采取的动作。拿不到决策时按 `optional`，
 * 即维持接入决策之前的交互——后端不可用不该让用户看到比平时更强的提示。
 */
export type UpdateAction = "none" | "optional" | "forced";

/** 渲染层登录后推给主进程的身份与自动更新偏好，供更新检查选择通道与空闲静默安装判定。 */
export interface UpdateIdentity {
  isInternal: boolean;
  channelPreference: UpdateChannelPreference;
  /** 是否开启自动下载与空闲静默更新；未传时按默认开启（true）处理，保持向后兼容。 */
  autoDownload?: boolean;
}

export interface UpdaterDownloadProgress {
  bytesPerSecond: number;
  percent: number;
  total: number;
  transferred: number;
}

export interface UpdaterCheckResult {
  available: boolean;
  version: string;
  currentVersion: string;
  action: UpdateAction;
  releaseNotes?: string | null;
  releaseDate?: string | null;
  rawJson?: unknown;
}

export type UpdaterEvent =
  | { type: "checking" }
  | {
      type: "available";
      version: string;
      action: UpdateAction;
      releaseNotes?: string | null;
      releaseDate?: string | null;
      rawJson?: unknown;
    }
  | { type: "not-available"; version: string }
  | { type: "progress"; progress: UpdaterDownloadProgress }
  | { type: "downloaded"; version: string }
  | { type: "error"; message: string; category: ErrorCategory; code: string };

/** 当前网络是否按量计费/热点，决定是否静默下载更新包。 */
export interface NetworkCostStatus {
  isMetered: boolean;
  isExpensive?: boolean;
  isConstrained?: boolean;
  source: "macos-nwpath" | "windows-costmanager" | "fallback" | "unsupported";
  details?: Record<string, unknown>;
}

/** 宿主当前是否存在活跃任务，用于点击重启更新前的任务保护与「等待完成后重启」。 */
export interface UpdaterHostWorkStatus {
  idle: boolean;
  activeSessions: number;
  activeTerminals: number;
  pendingInteractions: number;
  remoteControlConnected: boolean;
}

/** 静默更新相关的持久化状态摘要，用于渲染层在安装失败后绕过延迟并展示重试卡片。 */
export interface UpdaterStealthStatus {
  /** 上一次静默更新未生效的目标版本（若本轮启动检测到失败） */
  lastInstallFailedVersion: string | null;
  /** 各目标版本累计静默安装失败次数 */
  failedVersions: Record<string, number>;
}

/** 应用自动更新。更新源只由主进程按后端决策决定，渲染进程不能指定。 */
export const updaterIpc = {
  /** 已是最新（含开发环境跳过检查）时 available 为 false。 */
  check: defineInvoke<void, UpdaterCheckResult | null>("app_updater_check"),
  setIdentity: defineInvoke<UpdateIdentity, boolean>("app_updater_set_identity"),
  /** 页面里有没有没保存的文件改动：启动时报一次，之后变化时再报。有时不做空闲静默重启。 */
  setUnsavedFiles: defineInvoke<boolean, void>("app_updater_set_unsaved_files"),
  /** 返回下载到本地的安装包路径。 */
  download: defineInvoke<void, string[]>("app_updater_download"),
  /** 触发安装并退出重启；返回 true 只表示安装序列已启动。 */
  install: defineInvoke<void, boolean>("app_updater_install"),
  getNetworkCostStatus: defineInvoke<void, NetworkCostStatus>("app_network_cost_status"),
  /** 查询 Rust 宿主当前是否有活跃会话、后台终端、待确认交互或远程控制。 */
  getHostWorkStatus: defineInvoke<void, UpdaterHostWorkStatus>("app_updater_host_work_status"),
  /** 读取主进程记录的静默更新失败与熔断状态。 */
  getStealthStatus: defineInvoke<void, UpdaterStealthStatus>("app_updater_stealth_status"),
  event: defineEvent<UpdaterEvent>("app-updater:event"),
  /** 页面此刻能不能接应用菜单的「检查更新」，变化时报；没报过、页面换过都算不能。 */
  setMenuCheckReady: defineInvoke<boolean, void>("app_updater_set_menu_check_ready"),
  /** 用户点了应用菜单的「检查更新」，由页面打开自己的更新弹窗。 */
  menuCheck: defineEvent("app-updater:menu-check"),
} as const satisfies IpcContractGroup;
