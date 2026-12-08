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
  | { type: "error"; message: string };

/** 当前网络是否按量计费/热点，决定是否静默下载更新包。 */
export interface NetworkCostStatus {
  isMetered: boolean;
  isExpensive?: boolean;
  isConstrained?: boolean;
  source: "macos-nwpath" | "windows-costmanager" | "fallback" | "unsupported";
  details?: Record<string, unknown>;
}

/** 应用自动更新。更新源只由主进程按后端决策决定，渲染进程不能指定。 */
export const updaterIpc = {
  /** 已是最新（含开发环境跳过检查）时 available 为 false。 */
  check: defineInvoke<void, UpdaterCheckResult | null>("app_updater_check"),
  setIdentity: defineInvoke<UpdateIdentity, boolean>("app_updater_set_identity"),
  /** 返回下载到本地的安装包路径。 */
  download: defineInvoke<void, string[]>("app_updater_download"),
  /** 触发安装并退出重启；返回 true 只表示安装序列已启动。 */
  install: defineInvoke<void, boolean>("app_updater_install"),
  getNetworkCostStatus: defineInvoke<void, NetworkCostStatus>("app_network_cost_status"),
  event: defineEvent<UpdaterEvent>("app-updater:event"),
} as const satisfies IpcContractGroup;
