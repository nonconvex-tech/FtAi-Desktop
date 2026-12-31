import { BROWSER_SEARCH_ENGINE_CONFIG, buildSearchEngineUrl } from "./browser-search-engines";

export const BROWSER_BLANK_URL = "about:blank";
/**
 * webview 的 `webpreferences` 属性里携带标签 id 的键名。
 *
 * `<webview>` 只有设了 src 才会创建 Guest，而 `navigationHistory.restore()` 又要求
 * Guest 尚未提交过任何导航，两者只在主进程的 `did-attach-webview` 那一刻同时成立。
 * 主进程需要在那一刻知道 Guest 属于哪个标签，但 `will-attach-webview` 拿到的 params
 * 是固定白名单，自定义属性传不进去——`webpreferences` 是白名单里唯一能捎带信息、
 * 且各项本来就会被主进程无条件覆盖的字段，塞进去不会污染任何真实配置。
 */
export const BROWSER_GUEST_TAB_ID_PREF_KEY = "ftaiTabId";
/**
 * webview 的 `webpreferences` 属性里标记“来自启动快照恢复”的键名。
 *
 * 与 `ftaiTabId` 同一原因：快照里的旧下载链接会在 `did-attach-webview` 后立刻发请求并触发
 * `will-download`，来不及等渲染进程走异步 IPC 告知主进程，因此必须在 attach 参数里同步捎带。
 * 该标记只收紧行为（用户或 Agent 主动操作前拦截自动触发的下载），不授予任何额外权限。
 */
export const BROWSER_GUEST_RESTORED_PREF_KEY = "ftaiRestored";

/**
 * 拼出 `<webview webpreferences>` 的完整值：安全项在前、标签 id 与恢复标记追加在后。
 *
 * 与主进程 `parseGuestTabIdFromWebPreferences` / `parseGuestRestoredFromWebPreferences`
 * 是同一条约定的两端——键名写错在各自的单测里都发现不了，所以两侧都从这里取常量，由回环测试锁死。
 */
export function buildBrowserGuestWebPreferences(
  tabId: string,
  options?: { restored?: boolean },
): string {
  return "contextIsolation=yes,sandbox=yes,nodeIntegration=no,webSecurity=yes"
    + `,${BROWSER_GUEST_TAB_ID_PREF_KEY}=${tabId}`
    + (options?.restored ? `,${BROWSER_GUEST_RESTORED_PREF_KEY}=1` : "");
}
/**
 * 一次访问的来源。放在共享层是因为它是跨进程约定：Renderer 判定并上报，主进程复核后落盘。
 *
 * 只保留三类，Chromium 那十来种对历史列表没有意义。注意「没有来源」是有含义的第四种
 * 情况——它表示这次导航不是用户发起的（恢复导航栈、前进后退），不该记进历史。
 */
export type VisitTransition = "typed" | "link" | "reload";

export const VISIT_TRANSITIONS: readonly VisitTransition[] = ["typed", "link", "reload"];

export function isVisitTransition(value: unknown): value is VisitTransition {
  return typeof value === "string" && VISIT_TRANSITIONS.includes(value as VisitTransition);
}

export const BROWSER_SEARCH_ENGINE_IDS = ["baidu", "google", "bing"] as const;
export type BrowserSearchEngineId = (typeof BROWSER_SEARCH_ENGINE_IDS)[number];
export const DEFAULT_BROWSER_SEARCH_ENGINE: BrowserSearchEngineId = "bing";

/** 搜索候选已经表达了搜索意图，不能再次把带点的关键词判作域名。 */
export function browserSearchUrl(query: string, engine: BrowserSearchEngineId): string {
  return buildSearchEngineUrl(BROWSER_SEARCH_ENGINE_CONFIG[engine].search, { searchTerm: query.trim() });
}

/** 反解搜索词时用的模板：`https://www.baidu.com/s?wd=`，只保留主机、路径与参数名。 */
function searchUrlTemplates(): string[] {
  return Object.values(BROWSER_SEARCH_ENGINE_CONFIG)
    .map((engine) => buildSearchEngineUrl(engine.search, { searchTerm: "" }));
}

/**
 * 从历史地址里反解出搜索词。
 *
 * 只认引擎配置里那几个引擎——我们要反解的是**自己发出去的搜索**，
 * 不是天下所有搜索引擎，所以这张表就是完整的适配范围。用主机名 + 路径 + 参数名
 * 三者匹配，避免把 `google.com/search?q=` 之外的页面也当成搜索。
 */
export function extractSearchQuery(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  for (const template of searchUrlTemplates()) {
    const reference = new URL(template);
    if (parsed.host !== reference.host || parsed.pathname !== reference.pathname) continue;
    const param = [...reference.searchParams.keys()][0];
    if (!param) continue;
    // 用 searchParams 而不是手工截串：它会处理 + 号与百分号编码
    const query = parsed.searchParams.get(param)?.trim();
    if (query) return query;
  }
  return null;
}

export function isBrowserSearchEngineId(value: unknown): value is BrowserSearchEngineId {
  return typeof value === "string"
    && BROWSER_SEARCH_ENGINE_IDS.includes(value as BrowserSearchEngineId);
}

function looksLikeBrowserHost(input: string): boolean {
  return input === "localhost"
    || /^localhost:\d+(?:\/|$)/i.test(input)
    || /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/|$)/.test(input)
    || /^[^\s/]+\.[^\s/]+(?:\/.*)?$/.test(input);
}

function hasExplicitPort(input: string): boolean {
  const authority = input.split("/", 1)[0];
  return /:\d+$/.test(authority);
}

export function isAllowedBrowserUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:"
      || url.protocol === "https:"
      || url.href === BROWSER_BLANK_URL;
  } catch {
    return false;
  }
}

/**
 * 标签模型与地址栏共同允许的地址：HTTP(S)、空白页，外加 file://。
 *
 * file:// 用于本地网站产物预览，地址栏也接受手动输入——和常规浏览器一样，
 * 用户本来就能浏览本机文件。网页自己想跳到 file:// 仍会被 Chromium 拦下
 * （HTTP(S) 页面禁止导航到 file:），所以放开输入不等于放开网页的跳转能力。
 */
export function isAllowedBrowserTabUrl(value: string): boolean {
  if (isAllowedBrowserUrl(value)) return true;
  try {
    return new URL(value).protocol === "file:";
  } catch {
    return false;
  }
}

/** 地址栏同时接受 URL 与搜索词；显式写出的未知协议一律拒绝，不交给网页或系统处理。 */
export function resolveBrowserAddress(
  value: string,
  searchEngine: BrowserSearchEngineId = DEFAULT_BROWSER_SEARCH_ENGINE,
): string | null {
  const input = value.trim();
  if (!input) return BROWSER_BLANK_URL;
  if (isAllowedBrowserTabUrl(input)) return new URL(input).href;

  if (looksLikeBrowserHost(input)) {
    // 无协议的显式端口通常是本地或内网 HTTP 服务；端口本身无法证明 TLS，
    // 因此直接按 HTTP 打开。确实使用 TLS 的自定义端口应明确输入 https://。
    const scheme = /^(localhost|\d{1,3}(?:\.\d{1,3}){3})(?::|\/|$)/i.test(input)
      || hasExplicitPort(input)
      ? "http://"
      : "https://";
    const url = `${scheme}${input}`;
    return isAllowedBrowserUrl(url) ? new URL(url).href : null;
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(input)) return null;
  return browserSearchUrl(input, searchEngine);
}

export function browserAddressDisplayValue(url: string): string {
  return url === BROWSER_BLANK_URL ? "" : url;
}

/** 默认态只展示去掉 www. 的主机与端口；路径和完整 URL 留到地址栏进入编辑态后展示。 */
export function compactBrowserAddress(url: string): string {
  if (!url || url === BROWSER_BLANK_URL) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.host.replace(/^www\./i, "");
    }
    // 本地产物预览展示文件路径：file:/// 前缀对用户没有信息量，路径本身才是身份
    if (parsed.protocol === "file:") {
      const filePath = decodeURIComponent(parsed.pathname);
      // Windows 的 file:///C:/x 解出来是 /C:/x，去掉前导斜杠才是用户认得的写法
      return /^\/[A-Za-z]:/.test(filePath) ? filePath.slice(1) : filePath;
    }
    // 其余协议没有可提炼的主机，原样展示比截出半截更安全
    return url;
  } catch {
    return url;
  }
}

export function sanitizeBrowserFaviconUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 65_536) return null;
  if (value.startsWith("data:image/")) return value;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Chromium 可能按尺寸返回多个 favicon；跳过空值和不安全候选，选择第一个可展示资源。 */
export function selectBrowserFaviconUrl(values: readonly unknown[]): string | null {
  for (const value of values) {
    const faviconUrl = sanitizeBrowserFaviconUrl(value);
    if (faviconUrl) return faviconUrl;
  }
  return null;
}
