// 当前协议 8。协议 5 在协议 4（以对话分组为边界）之上加调试器转发：
// 扩展只转发调试命令（debugger.send）并在一轮结束时卸载（turn.end），取结构、算坐标等逻辑全在 FtAi；
// 按网址导航与前进后退都走调试器，所以删掉 tabs.navigate；扩展向 FtAi 发心跳 ping，并通知调试事件。
// 协议 6：删掉 tabs.opened 通知——网页自己开的新标签页不再告诉模型，
// 扩展照旧把新页收进分组，模型用 browser_tabs 看；扩展读取前先查弹窗随之一定装上。
// 协议 7：调试命令白名单加 DOM.setFileInputFiles，Chrome 支持上传。
// 协议 8：turn.end 带对话标题（扩展用它写 ✅ 分组名），debugger.detached 带对话 ID
// （用户点「取消」时 FtAi 据此记「已取消」）；新增 debugger.resume（用户在同一轮里亲手发了消息，
// 扩展清掉这个对话本轮的取消标记）。tabs.open 在后台打开、不动窗口前台。调试命令白名单不变。
// 旧扩展连上来会收到升级提示。
export const EXTERNAL_BROWSER_PROTOCOL_VERSION = 8;
export const EXTERNAL_BROWSER_METHODS = {
  app: ["handshake", "ping"],
  extension: ["browser.info", "group.list", "tabs.open", "tabs.read", "tabs.close", "group.close", "debugger.send", "turn.end", "debugger.resume"],
} as const;

// 通知与请求分别声明，避免无 ID 的消息误入有响应的方法表。
// 「app」是 FtAi 收到的通知（由扩展发出），「extension」是扩展收到的通知（由 FtAi 发出）。
export const EXTERNAL_BROWSER_NOTIFICATIONS = {
  app: ["debugger.event", "debugger.detached"],
  extension: ["connection.superseded"],
} as const;

/**
 * 扩展允许转发的调试命令（两侧共用同一份）。
 *
 * 作用是防止 FtAi 代码误用网络、存储、下载、关闭浏览器这些类别的命令，不是沙箱：
 * 下拉选择、遮挡检测、等文字出现要在页面里调函数，所以与内置浏览器一样放行
 * `DOM.resolveNode` / `Runtime.callFunctionOn` / `Runtime.evaluate`。
 * 内置控制器与 Chrome 动作层实际发出的命令必须全部在这张表里（由契约测试锁定）。
 */
export const EXTERNAL_BROWSER_DEBUGGER_COMMANDS: readonly string[] = [
  "Accessibility.enable", "Accessibility.getFullAXTree",
  "Page.getFrameTree", "Page.getLayoutMetrics", "Page.captureScreenshot",
  "Page.getNavigationHistory", "Page.navigateToHistoryEntry", "Page.navigate", "Page.reload", "Page.handleJavaScriptDialog",
  // 模型主动关页：走页面的 beforeunload，遇到「离开此网站？」时页面保留、对话框交给模型
  "Page.close",
  "DOM.scrollIntoViewIfNeeded", "DOM.getBoxModel", "DOM.getNodeForLocation", "DOM.resolveNode",
  // 上传：只设置文件选择框的文件；文件是否存在、站点与上传权限都由 FtAi 先核对
  "DOM.setFileInputFiles",
  "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText",
  "Runtime.callFunctionOn", "Runtime.evaluate",
];
/** 扩展转发给 FtAi 的调试事件：对话框弹出 / 关闭、主页面跳转、页面加载完成；其余（网络、控制台、DOM 变化）一律不转发。 */
export const EXTERNAL_BROWSER_FORWARDED_EVENTS: readonly string[] = [
  "Page.javascriptDialogOpening", "Page.javascriptDialogClosed", "Page.frameNavigated", "Page.loadEventFired",
];
/** 单条调试命令在扩展侧的时限，与内置浏览器一致（20 秒）。 */
export const EXTERNAL_BROWSER_DEBUGGER_COMMAND_TIMEOUT_MS = 20_000;
/** 扩展向 FtAi 发心跳的间隔与等待回应的时限（与 Codex 相同：30 秒、3 秒）。 */
export const EXTERNAL_BROWSER_HEARTBEAT_INTERVAL_MS = 30_000;
export const EXTERNAL_BROWSER_HEARTBEAT_TIMEOUT_MS = 3_000;

// Native Messaging 单帧上限维持 8 MiB；扩展按完整 JSON-RPC UTF-8 响应帧精确截断正文，不额外预留余量。
export const EXTERNAL_BROWSER_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
// 查询类请求暂用 10 秒兜底，避免宿主仍存活但扩展无响应时永久占住设置页。
export const EXTERNAL_BROWSER_REQUEST_TIMEOUT_MS = 10_000;
// 25 秒是选定的兜底余量，没有实测依据；必须晚于扩展自己的 20 秒读页超时。
export const EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS = 25_000;
export const EXTERNAL_BROWSER_BUSINESS_ERROR = -32000;

export type ExternalBrowserErrorCode =
  | "protocol_version_mismatch" | "extension_channel_mismatch" | "tab_not_found" | "browser_disconnected" | "invalid_params"
  | "chrome_open_failed" | "host_binary_missing" | "host_install_failed" | "unsupported_platform"
  | "page_not_readable" | "site_access_denied" | "tab_discarded" | "page_navigated" | "read_timeout" | "page_too_large"
  | "tab_not_in_group" | "no_history"
  // 调试器相关；command_failed 是 Chrome 自己拒绝了某条命令（比如节点已不存在），
  // 需要和上面这些「通道出了问题」的错误区分开，否则 FtAi 侧分不清「元素没了」和「命令被禁止 / 超时 / 被取消」。
  | "debugger_cancelled" | "debugger_attach_failed" | "dialog_pending" | "command_not_allowed" | "command_timeout" | "command_failed"
  // 用户点停止 / 这一轮已经结束，扩展因轮次过期拒绝的命令；与用户在横幅上点「取消」（debugger_cancelled）分开
  | "turn_stopped"
  // 画中画的预览截图：本轮没在这个标签上发过调试命令、或这一轮已经结束，主进程拒绝预览
  | "preview_unavailable";
export class ExternalBrowserError extends Error {
  constructor(public readonly code: ExternalBrowserErrorCode, public readonly params: Record<string, unknown> = {}) {
    super(code);
  }
}

export interface ExternalBrowserInfo {
  name: string;
  version: string;
  extensionVersion: string;
  instanceId: string;
}
export interface ExternalHandshake {
  protocolVersion: number;
  extensionId: string;
  extensionVersion: string;
  instanceId: string;
  browser: { name: string; version: string };
}
/**
 * 扩展只操作「本对话自己的标签页分组」。每个调用都带对话 ID 与对话标题，
 * 分组边界由扩展强制；标题随调用同步到分组名。
 */
export interface ExternalGroupParams { conversationId: string; title: string }
/** 分组里的一个标签页；`handedOverOrigin` 是用户拖进分组时它所在的站点，FtAi 自己开的为 null。 */
export interface ExternalGroupTab {
  id: string; title: string; url: string; handedOverOrigin: string | null;
  /** 网页弹出的独立小窗里的页面：不在分组里，但记为本对话的页面；分组内的页面不带这个字段。 */
  isPopupWindow?: boolean;
}
export interface ExternalOpenParams extends ExternalGroupParams { url: string }
export interface ExternalTabParams extends ExternalGroupParams { tabId: string }
export interface ExternalNavigationResult { tabId: string; url: string; title: string }
export interface ExternalCloseResult { tabId: string; result: "closed" | "released" }
export interface ExternalGroupCloseResult { closed: number; released: number }
/** 画中画给 Chrome 标签补截一张预览图：只带对话 ID 与 Chrome 标签编号。 */
export interface ExternalPreviewParams { conversationId: string; tabId: string }
/** 预览图的一帧：JPEG 的 dataUrl 与像素宽高；与模型的视口截图同参数（JPEG 质量 80、最长边 1568 设备像素）。 */
export interface ExternalPreviewFrame { dataUrl: string; width: number; height: number }

const invalid = () => new ExternalBrowserError("invalid_params");
/** 规范的 http(s) 站点（origin）；其余一律 null。 */
export function canonicalOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.origin === value ? value : null;
  } catch { return null; }
}
function webUrl(value: unknown): string {
  if (typeof value !== "string") throw invalid();
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) throw invalid();
    return value;
  } catch { throw invalid(); }
}
export function parseGroupParams(value: unknown): ExternalGroupParams {
  // 对话 ID 只作为扩展里的记录键；限长、禁控制字符，防止坏数据写进 storage
  if (!isRecord(value) || typeof value.conversationId !== "string" || !value.conversationId
    || value.conversationId.length > 200 || /[\u0000-\u001f\u007f]/.test(value.conversationId)
    || typeof value.title !== "string") throw invalid();
  return { conversationId: value.conversationId, title: value.title };
}
export function parseTabParams(value: unknown): ExternalTabParams {
  const group = parseGroupParams(value);
  if (!parseExternalTabId((value as Record<string, unknown>).tabId)) throw invalid();
  return { ...group, tabId: (value as Record<string, unknown>).tabId as string };
}
export function parseOpenParams(value: unknown): ExternalOpenParams {
  const group = parseGroupParams(value);
  return { ...group, url: webUrl((value as Record<string, unknown>).url) };
}
/** debugger.send 的参数：分组边界、命令白名单由扩展强制，这里只管形状。 */
export interface ExternalDebuggerSendParams extends ExternalTabParams { method: string; params?: Record<string, unknown> }
export function parseDebuggerSendParams(value: unknown): ExternalDebuggerSendParams {
  const target = parseTabParams(value);
  const { method, params } = value as Record<string, unknown>;
  // 空串的方法名也算「形状正确」：交给白名单判 command_not_allowed，而不是当成坏参数
  if (typeof method !== "string") throw invalid();
  if (params !== undefined && !isRecord(params)) throw invalid();
  return { ...target, method, ...(params !== undefined ? { params } : {}) };
}
/**
 * turn.end：对话 ID 必填；协议 8 起带对话当前标题，扩展用它写 ✅ 分组名。
 * 标题可以缺省：缺省或不是字符串时不带，扩展沿用最近一次请求带来的标题。
 */
export function parseTurnEndParams(value: unknown): { conversationId: string; title?: string } {
  const record = isRecord(value) ? value : {};
  const { conversationId } = parseGroupParams({ ...record, title: "" });
  return { conversationId, ...(typeof record.title === "string" ? { title: record.title } : {}) };
}

/** debugger.resume（协议 8）：只带对话 ID。 */
export function parseDebuggerResumeParams(value: unknown): { conversationId: string } {
  const record = isRecord(value) ? value : {};
  const { conversationId } = parseGroupParams({ ...record, title: "" });
  return { conversationId };
}

/** 扩展通知 FtAi 的两类事件，校验后交给订阅者；坏数据返回 null（丢弃）。 */
export type ExternalDebuggerNotification =
  | { kind: "event"; tabId: string; method: string; params: Record<string, unknown> }
  /** 协议 8：带上这个标签所属的对话（扩展知道时才有）。 */
  | { kind: "detached"; tabId: string; reason: string; conversationId?: string };
export function parseDebuggerNotification(
  name: "debugger.event" | "debugger.detached", value: unknown, instanceId: string,
): ExternalDebuggerNotification | null {
  if (!isRecord(value)) return null;
  const own = (id: unknown): id is string => parseExternalTabId(id)?.instanceId === instanceId;
  if (name === "debugger.event") {
    if (!own(value.tabId) || typeof value.method !== "string") return null;
    return { kind: "event", tabId: value.tabId, method: value.method, params: isRecord(value.params) ? value.params : {} };
  }
  if (!own(value.tabId) || typeof value.reason !== "string") return null;
  // 对话 ID 有就带（坏值当作没有）：用户点「取消」时 FtAi 靠它记「已取消」，没有就不记
  const conversationId = typeof value.conversationId === "string" && value.conversationId ? { conversationId: value.conversationId } : {};
  return { kind: "detached", tabId: value.tabId, reason: value.reason, ...conversationId };
}

export function parseGroupListResult(value: unknown, instanceId: string): { tabs: ExternalGroupTab[] } {
  if (!isRecord(value) || !Array.isArray(value.tabs)) throw invalid();
  return { tabs: value.tabs.map((tab) => {
    if (!isRecord(tab) || parseExternalTabId(tab.id)?.instanceId !== instanceId
      || typeof tab.title !== "string" || typeof tab.url !== "string"
      || (tab.handedOverOrigin !== null && canonicalOrigin(tab.handedOverOrigin) === null)
      || (tab.isPopupWindow !== undefined && typeof tab.isPopupWindow !== "boolean")) throw invalid();
    return { id: tab.id as string, title: tab.title, url: tab.url, handedOverOrigin: tab.handedOverOrigin as string | null,
      ...(tab.isPopupWindow === true ? { isPopupWindow: true } : {}) };
  }) };
}
export function parseNavigationResult(value: unknown, instanceId: string): ExternalNavigationResult {
  if (!isRecord(value) || parseExternalTabId(value.tabId)?.instanceId !== instanceId
    || typeof value.url !== "string" || typeof value.title !== "string") throw invalid();
  return { tabId: value.tabId as string, url: value.url, title: value.title };
}
export function parseCloseResult(value: unknown, tabId: string): ExternalCloseResult {
  if (!isRecord(value) || value.tabId !== tabId || (value.result !== "closed" && value.result !== "released")) throw invalid();
  return { tabId, result: value.result };
}
export function parseGroupCloseResult(value: unknown): ExternalGroupCloseResult {
  const count = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
  if (!isRecord(value) || !count(value.closed) || !count(value.released)) throw invalid();
  return { closed: value.closed as number, released: value.released as number };
}

export interface ExternalReadParams extends ExternalTabParams { expectedOrigin: string }
export interface ExternalReadResult { tabId: string; url: string; title: string; text: string; truncated: boolean }
export function parseReadParams(value: unknown): ExternalReadParams {
  const target = parseTabParams(value);
  // 必须是审批时冻结的规范站点；不能把任意 URL 或不透明 origin 当作已审批范围。
  const expectedOrigin = canonicalOrigin((value as Record<string, unknown>).expectedOrigin);
  if (!expectedOrigin) throw invalid();
  return { ...target, expectedOrigin };
}
export function parseReadResult(value: unknown, tabId: string): ExternalReadResult {
  if (!isRecord(value) || value.tabId !== tabId || typeof value.url !== "string"
    || typeof value.title !== "string" || typeof value.text !== "string" || typeof value.truncated !== "boolean") {
    throw new ExternalBrowserError("invalid_params");
  }
  return { tabId, url: value.url, title: value.title, text: value.text, truncated: value.truncated };
}
/** 本机宿主（连接程序）准备失败的错误码——缺随应用的宿主程序 / 写入清单或程序失败。 */
export type ExternalNativeHostErrorCode = "host_binary_missing" | "host_install_failed";
/**
 * 本机宿主的准备状态，主进程在启动后与「重试」时推送。
 * 缺省表示还没开始检查（启动后马上会开始）；平台不支持时界面按连接状态的 unsupported 显示，不看这个字段。
 */
export type ExternalNativeHostStatus =
  | { state: "installing" }
  | { state: "ready" }
  | { state: "failed"; code: ExternalNativeHostErrorCode };

/**
 * 「安装到 Chrome」的结果（外部安装，只在 macOS 正式档）：
 * - `written`：清单已写好，Chrome 下次启动时从应用商店安装；
 * - `already_installed`：扩展已经装上，没有写清单；
 * - `removed`：用户在 Chrome 里移除过这个扩展，Chrome 不会再按清单安装，没有写清单，改为引导去应用商店；
 * - `chrome_missing`：本机没有 Google Chrome，没有写清单。
 */
export type ExternalInstallResult = "written" | "already_installed" | "removed" | "chrome_missing";
/**
 * 「重启 Chrome」的结果：
 * - `restarted`：Chrome 开着，已退出并重新打开；
 * - `launched`：Chrome 没开，直接打开；
 * - `quit_timeout`：没能自动重启，不强制结束，由用户手动重启。包括 Chrome 在时限内没退出、osascript 失败（如 macOS 没放行
 *   FtAi 控制 Chrome）而 Chrome 还开着、查不了 Chrome 进程（不知道开没开，不贸然退出或打开）。
 */
export type ExternalRestartResult = "restarted" | "launched" | "quit_timeout";

/**
 * 「能否访问 Chrome 应用商店」的探测结果：主进程请求一次应用商店的更新服务，按回应判定。
 * - `reachable`：能访问，本扩展的商店条目可以安装、更新；
 * - `unreachable`：访问不了（超时、连不上、非 200、正文读不懂等）；
 * - `unpublished`：能访问，但应用商店里没有这个扩展（条目未发布）。
 */
export type WebStoreProbeResult = "reachable" | "unreachable" | "unpublished";

/**
 * 已装扩展的安装方式，按 Chrome 配置里该扩展记着的来源编号换算：
 * 应用商店 / 外部安装（「安装到 Chrome」写的清单）/ 离线包（解压版）/ 其他。
 */
export type ExternalInstallSource = "webstore" | "external" | "unpacked" | "other";

type ExternalBrowserStatusCommon = {
  channel?: "dev" | "production";
  nativeHost?: ExternalNativeHostStatus;
  extensionInstalled?: boolean;
  /**
   * 外部安装的清单文件（Chrome External Extensions 目录下本档位扩展 ID 的 json）在不在：
   * 在而扩展还没装上，说明已写好清单、等 Chrome 重启后安装。只有正式档、macOS 上才检查，缺省按不在。
   */
  externalManifest?: boolean;
  /**
   * Chrome 的配置里是否记着用户移除过本档位扩展（只读检查，不清除记录）：
   * 正式档、清单在、扩展没装时由状态检测顺带查一次。记着时 Chrome 不会再按清单安装，界面改为引导去应用商店。缺省按没有。
   */
  externalRemoved?: boolean;
  /**
   * 已装扩展的安装方式（读 Chrome 配置得出），用来决定更新提示与是否建议换成商店版。
   * 扩展没装或读不出来时缺省。
   */
  installSource?: ExternalInstallSource;
  /**
   * 当前档位扩展产物的绝对路径，给设置页安装引导显示和复制。
   * 只有主进程能从开发版入口定位到仓库时才有；正式安装包里没有仓库，这个字段缺省，界面退回相对路径。
   */
  extensionDirectory?: string;
};

/** socket 服务自己知道的状态：连接、本机组件与档位。下载信息由 IPC 层补上（{@link ExternalBrowserStatus}）。 */
export type ExternalBrowserConnectionStatus = ExternalBrowserStatusCommon & (
  | { state: "disconnected" }
  | { state: "unsupported" }
  | { state: "connected"; browser: ExternalBrowserInfo }
  | { state: "version_mismatch"; upgrade: "app" | "extension"; appProtocolVersion: number; extensionProtocolVersion: number }
);

/** 交给渲染进程的状态（查询与推送都是它）：连接状态加上这个构建的扩展下载信息，两项都必有。 */
export type ExternalBrowserStatus = ExternalBrowserConnectionStatus & {
  /**
   * 这个构建有没有扩展下载地址（构建时注入 `FTAI_BROWSER_EXTENSION_DOWNLOAD_URL`）：有时访问不了应用商店的用户走离线包，
   * 没有时设置页不给离线包这条途径（应用商店也访问不了时只说明，没有安装按钮）。
   */
  download: boolean;
  /** 配套的扩展版本（构建时的扩展 package.json 版本）：只下载这一版，已连接的扩展比它旧时详情页提示有新版。 */
  pairedExtensionVersion: string;
};

export type RpcHandler = (params: unknown) => unknown | Promise<unknown>;
export type RpcMethods = Record<string, RpcHandler>;
export type RpcNotifications = Record<string, (params: unknown) => void | Promise<void>>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function isInstanceId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

export function makeExternalTabId(instanceId: string, tabId: number): string {
  if (!isInstanceId(instanceId) || !Number.isSafeInteger(tabId) || tabId < 0) {
    throw new ExternalBrowserError("invalid_params");
  }
  return `external:${instanceId}:${tabId}`;
}

export function parseExternalTabId(id: unknown): { instanceId: string; tabId: number } | null {
  if (typeof id !== "string") return null;
  const match = /^external:([a-zA-Z0-9_-]{1,128}):(0|[1-9]\d*)$/.exec(id);
  if (!match) return null;
  const tabId = Number(match[2]);
  return Number.isSafeInteger(tabId) ? { instanceId: match[1], tabId } : null;
}

export function protocolUpgradeTarget(appVersion: number, extensionVersion: number): "app" | "extension" | null {
  return appVersion === extensionVersion ? null : appVersion < extensionVersion ? "app" : "extension";
}

// 这里只解析旧版已有的字段；身份留到 App 比对版本之后校验，旧扩展才能收到升级提示。
export function parseHandshake(value: unknown): Omit<ExternalHandshake, "extensionId"> & { extensionId?: unknown } {
  if (!isRecord(value) || !Number.isSafeInteger(value.protocolVersion) || Number(value.protocolVersion) < 0
    || !isInstanceId(value.instanceId) || typeof value.extensionVersion !== "string" || !value.extensionVersion
    || !isRecord(value.browser) || value.browser.name !== "Chrome" || typeof value.browser.version !== "string") {
    throw new ExternalBrowserError("invalid_params");
  }
  return value as unknown as Omit<ExternalHandshake, "extensionId"> & { extensionId?: unknown };
}


