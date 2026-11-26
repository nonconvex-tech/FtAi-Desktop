import type { ExternalBrowserErrorCode, ExternalBrowserStatus, ExternalNativeHostErrorCode } from "@shared/browser/external/protocol";

export interface ExternalBrowserSettingsUi {
  /**
   * 主行右侧（宿主默认安装）：正在准备本机组件（转圈）/ 管理 / 安装失败后的「重试」；
   * 平台不支持时为 null。没有「安装」入口。
   */
  primary: "preparing" | "manage" | "retry" | null;
  /** 宿主安装失败的原因（错误码），只在 primary 为 "retry" 时有。 */
  hostFailure: ExternalNativeHostErrorCode | null;
  installation: "installed" | "missing" | null;
  connection: boolean;
  extensionAction: "install" | "remove" | null;
  enableHint: boolean;
  /** 设置页主页面是否显示安装步骤卡片（开发档：从源码构建后「加载已解压」）。 */
  installGuide: boolean;
  /** 设置页主页面是否显示商店页引导（正式档：从 Chrome 应用商店安装）。与 `installGuide` 互斥。 */
  storeGuide: boolean;
}

export function getExternalBrowserSettingsUi(
  status: ExternalBrowserStatus,
  _error: ExternalBrowserErrorCode | null,
): ExternalBrowserSettingsUi {
  const supported = status.state !== "unsupported";
  // 平台不支持时不看宿主状态：按「当前系统暂不支持」显示，不算安装失败
  const host = supported ? status.nativeHost : undefined;
  const hostReady = host?.state === "ready";
  const hostFailure = host?.state === "failed" ? host.code : null;
  // 握手成功已证明当前扩展存在；磁盘检测可能尚未完成。
  const installed = status.state === "connected" || !!status.extensionInstalled;
  // 引导只在连接程序就绪、但扩展没装好时给；扩展被停用仍算装好，由详情页的启用提示接手。
  // 连接程序失败时只显示失败说明和「重试」：引导第 1、3 步是仓库里的命令和路径，宿主坏了照着做也修不好，
  // 而且会把「扩展已装好、已连上」的界面冲成一整套安装步骤（实测）。「正在准备」时同样不显示。
  const guide = supported && hostReady && !installed;
  // 引导按档位分成两套：正式档的扩展从 Chrome 应用商店安装，第 1 步是打开商店页；
  // 开发档不经过商店，仍是「加载已解压」四步。档位缺省按开发档，与主进程各处 `channel ?? "dev"` 的兜底一致。
  const production = status.channel === "production";
  return {
    // 字段缺省（主进程还没开始检查）与正在装一样按「正在准备」显示；「重试」只在失败时出现
    primary: !supported ? null : hostReady ? "manage" : hostFailure ? "retry" : "preparing",
    hostFailure,
    installation: hostReady ? installed ? "installed" : "missing" : null,
    connection: hostReady && installed,
    extensionAction: hostReady ? installed ? "remove" : "install" : null,
    enableHint: hostReady && installed && status.state !== "connected",
    installGuide: guide && !production,
    storeGuide: guide && production,
  };
}

/** 安装步骤第 1 步：当前档位扩展的构建命令。 */
export function extensionBuildCommand(channel: "dev" | "production" | undefined): string {
  // 缺档位按开发档，与主进程各处 `channel ?? "dev"` 的兜底一致
  return channel === "production" ? "pnpm build:browser-extension:production" : "pnpm build:browser-extension";
}

/** 安装步骤第 3 步：扩展目录，主进程给了绝对路径就用，否则退回仓库内的相对路径。 */
export function installGuideDirectory(status: ExternalBrowserStatus): string {
  return status.extensionDirectory ?? `apps/browser-extension/dist/${status.channel === "production" ? "production" : "dev"}`;
}
