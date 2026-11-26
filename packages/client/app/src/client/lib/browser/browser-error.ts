/**
 * 内置浏览器加载失败的分类。
 *
 * Chromium 的 net error 有几百个，但用户能采取的行动只有有限几类。这里按
 * 「用户该做什么」而不是「底层出了什么」聚合：同一分类共用标题、说明与排查
 * 建议；未收录的错误码回落到通用网络失败，仍照原样展示 Chromium 的 ERR_ 名称，
 * 便于用户拿它去搜索。
 */
export type BrowserFailureCategory =
  | "connectionRefused"
  | "hostNotFound"
  | "connectionClosed"
  | "connectionFailed"
  | "timedOut"
  | "offline"
  | "emptyResponse"
  | "tooManyRedirects"
  | "certificateDateInvalid"
  | "certificateNameInvalid"
  | "certificateAuthorityInvalid"
  | "tls"
  | "unsupportedProtocol"
  | "browserUnavailable"
  | "rendererUnavailable"
  | "unknown";

/** 错误页大标题只有三种语气：站点打不开、本机断网、应用侧打不开。 */
export type BrowserFailureTitle = "siteUnreachable" | "offline" | "pageUnavailable";

/** 「尝试:」列表里的可执行建议，与文案键一一对应。 */
export type BrowserFailureSuggestion =
  | "checkAddress"
  | "checkConnection"
  | "checkProxy"
  | "checkClock"
  | "reloadPage";

export interface BrowserFailureInfo {
  category: BrowserFailureCategory;
  title: BrowserFailureTitle;
  /** 展示用的错误码，一律是来源系统给出的原名，不做翻译也不另造。 */
  errorCode: string;
  suggestions: readonly BrowserFailureSuggestion[];
  /** 是否提供可展开的网络排查详情（挂在 checkProxy 那条建议上）。 */
  expandable: boolean;
}

interface NetErrorRule {
  category: BrowserFailureCategory;
  name: string;
}

/** 取值来自 Chromium `net/base/net_error_list.h`，只收录能给出差异化建议的错误。 */
const NET_ERRORS: ReadonlyMap<number, NetErrorRule> = new Map([
  [-2, { category: "unknown", name: "ERR_FAILED" }],
  [-7, { category: "timedOut", name: "ERR_TIMED_OUT" }],
  [-20, { category: "unknown", name: "ERR_BLOCKED_BY_CLIENT" }],
  [-27, { category: "unknown", name: "ERR_BLOCKED_BY_RESPONSE" }],
  [-100, { category: "connectionClosed", name: "ERR_CONNECTION_CLOSED" }],
  [-101, { category: "connectionClosed", name: "ERR_CONNECTION_RESET" }],
  [-102, { category: "connectionRefused", name: "ERR_CONNECTION_REFUSED" }],
  [-103, { category: "connectionClosed", name: "ERR_CONNECTION_ABORTED" }],
  [-104, { category: "connectionFailed", name: "ERR_CONNECTION_FAILED" }],
  [-105, { category: "hostNotFound", name: "ERR_NAME_NOT_RESOLVED" }],
  [-106, { category: "offline", name: "ERR_INTERNET_DISCONNECTED" }],
  [-107, { category: "tls", name: "ERR_SSL_PROTOCOL_ERROR" }],
  [-109, { category: "connectionFailed", name: "ERR_ADDRESS_UNREACHABLE" }],
  [-113, { category: "tls", name: "ERR_SSL_VERSION_OR_CIPHER_MISMATCH" }],
  [-117, { category: "tls", name: "ERR_BAD_SSL_CLIENT_AUTH_CERT" }],
  [-118, { category: "timedOut", name: "ERR_CONNECTION_TIMED_OUT" }],
  [-130, { category: "connectionFailed", name: "ERR_PROXY_CONNECTION_FAILED" }],
  [-137, { category: "hostNotFound", name: "ERR_NAME_RESOLUTION_FAILED" }],
  [-200, { category: "certificateNameInvalid", name: "ERR_CERT_COMMON_NAME_INVALID" }],
  [-201, { category: "certificateDateInvalid", name: "ERR_CERT_DATE_INVALID" }],
  [-202, { category: "certificateAuthorityInvalid", name: "ERR_CERT_AUTHORITY_INVALID" }],
  [-206, { category: "certificateAuthorityInvalid", name: "ERR_CERT_REVOKED" }],
  [-207, { category: "certificateAuthorityInvalid", name: "ERR_CERT_INVALID" }],
  [-208, { category: "certificateAuthorityInvalid", name: "ERR_CERT_WEAK_SIGNATURE_ALGORITHM" }],
  [-212, { category: "certificateAuthorityInvalid", name: "ERR_CERT_NAME_CONSTRAINT_VIOLATION" }],
  [-213, { category: "certificateAuthorityInvalid", name: "ERR_CERT_VALIDITY_TOO_LONG" }],
  [-217, { category: "certificateAuthorityInvalid", name: "ERR_CERT_KNOWN_INTERCEPTION_BLOCKED" }],
  [-302, { category: "unsupportedProtocol", name: "ERR_UNKNOWN_URL_SCHEME" }],
  [-310, { category: "tooManyRedirects", name: "ERR_TOO_MANY_REDIRECTS" }],
  [-324, { category: "emptyResponse", name: "ERR_EMPTY_RESPONSE" }],
]);

/** 应用自身抛出的失败原因；这些不是网络错误，错误码位置直接展示原始标识。 */
const INTERNAL_ERRORS: ReadonlyMap<string, BrowserFailureCategory> = new Map([
  ["unsupported_protocol", "unsupportedProtocol"],
  ["ipc_unavailable", "browserUnavailable"],
  ["browser_partition_invalid", "browserUnavailable"],
  ["browser_context_menu_labels_invalid", "browserUnavailable"],
  ["renderer_process_gone", "rendererUnavailable"],
  // 页面长时间无响应被宿主移除：用户能做的与进程崩溃一样，都是重新加载
  ["renderer_unresponsive", "rendererUnavailable"],
  ["guest_destroyed", "rendererUnavailable"],
  ["guest_unavailable", "rendererUnavailable"],
]);

const TITLES: Record<BrowserFailureCategory, BrowserFailureTitle> = {
  connectionRefused: "siteUnreachable",
  hostNotFound: "siteUnreachable",
  connectionClosed: "siteUnreachable",
  connectionFailed: "siteUnreachable",
  timedOut: "siteUnreachable",
  offline: "offline",
  emptyResponse: "siteUnreachable",
  tooManyRedirects: "siteUnreachable",
  certificateDateInvalid: "siteUnreachable",
  certificateNameInvalid: "siteUnreachable",
  certificateAuthorityInvalid: "siteUnreachable",
  tls: "siteUnreachable",
  unsupportedProtocol: "pageUnavailable",
  browserUnavailable: "pageUnavailable",
  rendererUnavailable: "pageUnavailable",
  unknown: "siteUnreachable",
};

const SUGGESTIONS: Record<BrowserFailureCategory, readonly BrowserFailureSuggestion[]> = {
  connectionRefused: ["checkAddress", "checkConnection", "checkProxy"],
  hostNotFound: ["checkAddress", "checkConnection", "checkProxy"],
  connectionClosed: ["checkConnection", "checkProxy"],
  connectionFailed: ["checkConnection", "checkProxy"],
  timedOut: ["checkConnection", "checkProxy"],
  offline: ["checkConnection"],
  emptyResponse: ["reloadPage", "checkProxy"],
  tooManyRedirects: ["reloadPage", "checkAddress"],
  // 证书问题给不出网络层建议，多说一句反而把用户引向无关排查。
  certificateDateInvalid: ["checkClock"],
  certificateNameInvalid: ["checkAddress"],
  certificateAuthorityInvalid: [],
  tls: ["checkConnection", "checkProxy"],
  unsupportedProtocol: ["checkAddress"],
  browserUnavailable: [],
  rendererUnavailable: ["reloadPage"],
  unknown: ["checkConnection", "checkProxy"],
};

const ERROR_NAME_PATTERN = /^ERR_[A-Z\d_]+$/;

function describe(category: BrowserFailureCategory, errorCode: string): BrowserFailureInfo {
  const suggestions = SUGGESTIONS[category];
  return {
    category,
    title: TITLES[category],
    errorCode,
    suggestions,
    expandable: suggestions.includes("checkProxy"),
  };
}

/**
 * 把 `did-fail-load` 的错误码或应用侧失败原因解析成错误页所需的展示信息。
 *
 * 错误码一律展示来源系统的原名：网络失败用 Chromium 的 ERR_ 名称，应用侧失败用
 * 内部原因标识。不为应用侧故障编造 ERR_ 码——那会让用户拿它去搜到无关的网络文档。
 *
 * @param code 数字为 Chromium net error；`"renderer"` / `"setup"` 为应用侧失败。
 * @param description Chromium 的 errorDescription，或应用侧的失败原因标识。
 */
export function resolveBrowserFailure(
  code: number | "renderer" | "setup",
  description = "",
): BrowserFailureInfo {
  const trimmed = description.trim();
  if (typeof code !== "number") {
    // 应用侧原因标识无法枚举完全，未收录时按「浏览器组件不可用」兜底：
    // 落到 unknown 会把标题显示成站点问题，把用户引去排查网络。
    return describe(INTERNAL_ERRORS.get(trimmed) ?? "browserUnavailable", trimmed || code);
  }
  const rule = NET_ERRORS.get(code);
  if (rule) return describe(rule.category, rule.name);
  // 未收录的错误码：Chromium 的 errorDescription 本身就是 ERR_ 名称，照搬即可。
  return describe("unknown", ERROR_NAME_PATTERN.test(trimmed) ? trimmed : "ERR_FAILED");
}
