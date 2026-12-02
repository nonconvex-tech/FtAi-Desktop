import type {
  ExternalBrowserErrorCode,
  ExternalBrowserStatus,
  ExternalInstallResult,
  ExternalNativeHostErrorCode,
} from "@shared/browser/external/protocol";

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
  /**
   * 正式档的安装引导：主按钮「安装到 Chrome」（形态见 `externalInstall`）→ 确认连接，应用商店降为备用一行。
   * 显示条件与 `installGuide` 相同（本机组件就绪、扩展没装），只是档位不同，两者互斥。
   */
  storeGuide: boolean;
  /**
   * 正式档的离线直装兜底（折叠收纳在商店引导下方）：仅当构建注入了下载地址时提供，
   * 覆盖用户无法访问 Chrome 应用商店的场景。
   */
  downloadFallback: boolean;
  /**
   * 正式档、协议不符且要更新的是扩展：Chrome 行与详情页提示「需要更新」。
   * 详情页主按钮前往应用商店更新；若构建有下载地址，同步提供离线安装包下载兜底。
   */
  updateRequired: boolean;
  /**
   * 正式档、已连接、协议没变但扩展版本低于配套版本：只在详情页轻提示「有新版扩展」；主列表不提示，模型照常可用。
   * 商店可作为更新入口，不依赖构建是否带离线下载地址。
   */
  updateAvailable: boolean;
  /**
   * 外部安装（正式档、本机组件就绪、扩展没装）：
   * - `"available"`：显示「安装到 Chrome」主按钮（移除过时主按钮换成前往应用商店，见 `externalInstallBlocked`）；
   * - `"pending"`：清单已写好、Chrome 没有记着移除过，等 Chrome 重启后安装；
   * 开发档、扩展已装（含已连接、已装未启用、用离线包装的）、本机组件没就绪、平台不支持时为 null。
   */
  externalInstall: "available" | "pending" | null;
  /**
   * 装不上的原因，只在 `externalInstall` 为 `"available"` 时有（等 Chrome 安装时不看）：
   * - `"removed"`：Chrome 记着用户移除过（状态里的 `externalRemoved`，或上一次「安装到 Chrome」因此没写清单），
   *   Chrome 不会再按清单安装，改为引导去应用商店；
   * - `"chrome_missing"`：上一次「安装到 Chrome」没有找到 Google Chrome。
   */
  externalInstallBlocked: "removed" | "chrome_missing" | null;
}

/**
 * Chrome 扩展版本号（manifest `version`）：1～4 段非负整数，逐段按数字比，缺的段按 0（产品约束，见 apps/browser-extension/README.md「直装与发布」）。
 * 读不懂时为 null，调用方据此不提示「有新版扩展」，宁可漏报也不误报。
 */
function parseExtensionVersion(version: string | undefined): number[] | null {
  if (!version || !/^\d+(\.\d+){0,3}$/.test(version)) return null;
  const parts = version.split(".").map(Number);
  while (parts.length < 4) parts.push(0);
  return parts;
}

/** `current` 比 `paired` 旧；任一读不懂时为 false。 */
export function extensionVersionBehind(current: string | undefined, paired: string | undefined): boolean {
  const left = parseExtensionVersion(current);
  const right = parseExtensionVersion(paired);
  if (!left || !right) return false;
  for (let index = 0; index < 4; index++) {
    if (left[index] !== right[index]) return left[index] < right[index];
  }
  return false;
}

/**
 * 外部安装两项的推导，调用方已确认前提（正式档、本机组件就绪、扩展没装）：
 * - Chrome 记着移除过：不会再按清单安装，清单在也不再等，说明移除过、引导去应用商店；
 * - 清单在：等 Chrome 重启后安装，这时不说明上一次没写清单的原因；
 * - 其余可以安装，带上上一次没写清单的原因（移除过 / 找不到 Chrome）。
 */
function externalInstallState(
  status: ExternalBrowserStatus,
  lastInstall: ExternalInstallResult | null | undefined,
): Pick<ExternalBrowserSettingsUi, "externalInstall" | "externalInstallBlocked"> {
  if (status.externalRemoved) return { externalInstall: "available", externalInstallBlocked: "removed" };
  if (status.externalManifest) return { externalInstall: "pending", externalInstallBlocked: null };
  const blocked = lastInstall === "removed" || lastInstall === "chrome_missing" ? lastInstall : null;
  return { externalInstall: "available", externalInstallBlocked: blocked };
}

export function getExternalBrowserSettingsUi(
  status: ExternalBrowserStatus,
  _error: ExternalBrowserErrorCode | "download_unavailable" | "external_install_failed" | null,
  /** 上一次「安装到 Chrome」的结果；没点过为 null 或不传。 */
  lastInstall?: ExternalInstallResult | null,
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
  // 引导按档位分成两套：正式档以 Chrome 应用商店为主路径，若构建注入了下载地址则在下方折叠提供离线直装兜底；
  // 开发档仍是从源码构建、「加载已解压」四步。档位缺省按开发档，与主进程各处 `channel ?? "dev"` 的兜底一致。
  // `download` 只认 true：旧主进程或缺字段时按没有离线下载地址，不显示离线兜底入口。
  const production = status.channel === "production";
  const download = status.download === true;
  // 需要更新：只在正式档、要更新的是扩展时提示更新；要升级的是 FtAi、或开发档（重新构建）照旧各自的说法
  const updateRequired = production && status.state === "version_mismatch" && status.upgrade === "extension";
  // 有新版：协议没变才比版本（协议不符时由上一条接手），商店可直接更新所以不再强依赖离线下载地址；开发档随源码走、不比
  const updateAvailable = production && status.state === "connected"
    && extensionVersionBehind(status.browser.extensionVersion, status.pairedExtensionVersion);
  // 外部安装与商店引导同一前提（正式档、本机组件就绪、扩展没装）：扩展一装上（不论从哪装的）就不再出现，
  // 上一次的结果与移除记录也随之不看，换到开发档同样不看
  const { externalInstall, externalInstallBlocked } = guide && production
    ? externalInstallState(status, lastInstall)
    : { externalInstall: null, externalInstallBlocked: null };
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
    downloadFallback: guide && production && download,
    updateRequired,
    updateAvailable,
    externalInstall,
    externalInstallBlocked,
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
