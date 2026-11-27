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
  /**
   * 正式档的下载引导（构建有下载地址）：四行——下载扩展、打开开发者模式、拖入安装包、确认连接。
   * 显示条件与 `installGuide` 相同（本机组件就绪、扩展没装），只是档位不同，两者互斥。
   */
  downloadGuide: boolean;
  /** 正式档、构建没有下载地址：引导分组只显示「这个版本没有提供扩展下载」。与 `downloadGuide` 互斥。 */
  downloadUnavailable: boolean;
  /**
   * 正式档、协议不符且要更新的是扩展：Chrome 行与详情页提示「需要更新」。下载按钮只在详情页，构建没有下载地址时那个位置
   * 换成「这个版本没有提供扩展下载」，提示本身照常出。
   */
  updateRequired: boolean;
  /**
   * 正式档、已连接、协议没变但扩展版本低于配套版本：只在详情页轻提示「有新版扩展」+ 下载按钮；主列表不提示，模型照常可用。
   * 构建没有下载地址时不出（给不了下载）。
   */
  updateAvailable: boolean;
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

export function getExternalBrowserSettingsUi(
  status: ExternalBrowserStatus,
  _error: ExternalBrowserErrorCode | "download_unavailable" | null,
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
  // 引导按档位分成两套：正式档的扩展不上架，从下载站下载 zip、在开发者模式下拖进扩展页（构建没注入下载地址时只说
  // 「这个版本没有提供扩展下载」）；开发档仍是从源码构建、「加载已解压」四步。档位缺省按开发档，与主进程各处
  // `channel ?? "dev"` 的兜底一致。`download` 只认 true：旧主进程或缺字段时按没有下载地址，不出拿不到文件的按钮。
  const production = status.channel === "production";
  const download = status.download === true;
  // 需要更新：只在正式档、要更新的是扩展时提示下载新版；要升级的是 FtAi、或开发档（重新构建）照旧各自的说法
  const updateRequired = production && status.state === "version_mismatch" && status.upgrade === "extension";
  // 有新版：协议没变才比版本（协议不符时由上一条接手），开发档的扩展随源码走、不比
  const updateAvailable = production && download && status.state === "connected"
    && extensionVersionBehind(status.browser.extensionVersion, status.pairedExtensionVersion);
  return {
    // 字段缺省（主进程还没开始检查）与正在装一样按「正在准备」显示；「重试」只在失败时出现
    primary: !supported ? null : hostReady ? "manage" : hostFailure ? "retry" : "preparing",
    hostFailure,
    installation: hostReady ? installed ? "installed" : "missing" : null,
    connection: hostReady && installed,
    extensionAction: hostReady ? installed ? "remove" : "install" : null,
    enableHint: hostReady && installed && status.state !== "connected",
    installGuide: guide && !production,
    downloadGuide: guide && production && download,
    downloadUnavailable: guide && production && !download,
    updateRequired,
    updateAvailable,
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
