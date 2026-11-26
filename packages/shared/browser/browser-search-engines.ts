/**
 * 搜索引擎配置。
 *
 * 数据模型照搬 Firefox 的 search-config-v2（application-services `components/search`）：
 * 一个引擎的每个用途各自是一条 URL 配置，包含固定参数、搜索词参数名，以及接收当前语言的参数名。
 * 来源清单见 `packages/client/app/src/client/lib/licenses/upstream-sources.ts`。
 *
 * 为什么不再把端点写在请求代码里：引擎的联想接口参数各不相同（Google 用 `hl` 传语言、
 * Bing 用 `market` 与 `language` 两个参数、百度要求显式声明编码），把这些差异留在数据里，
 * 请求代码就只剩「按配置拼 URL」，新增引擎或改参数不必碰网络与解析逻辑。
 */
import type { BrowserSearchEngineId } from "./browser-navigation";

export interface SearchEngineUrlConfig {
  /** 不含查询串的地址。 */
  base: string;
  /** 固定查询参数。 */
  params: Record<string, string>;
  /** 搜索词使用的参数名。 */
  searchTermParamName: string;
  /**
   * 接收当前语言的参数名。
   *
   * 同一个语言值可能对应多个参数（Bing 同时要 `market` 与 `language`），
   * 所以这里是数组而不是单个名字。
   */
  localeParamNames?: readonly string[];
}

export interface BrowserSearchEngineConfig {
  search: SearchEngineUrlConfig;
  suggestions: SearchEngineUrlConfig;
}

export const BROWSER_SEARCH_ENGINE_CONFIG: Record<BrowserSearchEngineId, BrowserSearchEngineConfig> = {
  baidu: {
    search: { base: "https://www.baidu.com/s", params: {}, searchTermParamName: "wd" },
    suggestions: {
      base: "https://suggestion.baidu.com/su",
      // 百度 OpenSearch 默认编码不是 UTF-8，显式请求编码后仍以响应 charset 为准解码。
      params: { action: "opensearch", ie: "utf-8", oe: "utf-8" },
      searchTermParamName: "wd",
    },
  },
  google: {
    search: { base: "https://www.google.com/search", params: {}, searchTermParamName: "q" },
    suggestions: {
      base: "https://suggestqueries.google.com/complete/search",
      // `client=firefox` 是上游也在用的取值：返回纯 JSON 数组，不需要 JSONP 回调。
      params: { client: "firefox", ie: "utf-8", oe: "utf-8" },
      searchTermParamName: "q",
      localeParamNames: ["hl"],
    },
  },
  bing: {
    search: { base: "https://www.bing.com/search", params: {}, searchTermParamName: "q" },
    suggestions: {
      base: "https://api.bing.com/osjson.aspx",
      params: {},
      searchTermParamName: "query",
      localeParamNames: ["market", "language"],
    },
  },
};

/**
 * 按配置拼出请求地址。
 *
 * 搜索地址用 `encodeURIComponent` 而不是 `URLSearchParams`：前者把空格编成 `%20`，
 * 后者编成 `+`。历史里已经存着按前者写下的搜索地址，反解逻辑也只认这一种写法，
 * 换编码会让旧记录反解不出来。
 */
export function buildSearchEngineUrl(
  config: SearchEngineUrlConfig,
  options: { searchTerm?: string; locale?: string } = {},
): string {
  const params = new URLSearchParams(config.params);
  if (config.localeParamNames?.length && options.locale) {
    for (const name of config.localeParamNames) params.set(name, options.locale);
  }
  const rest = params.toString();
  const term = options.searchTerm === undefined
    ? ""
    : `${config.searchTermParamName}=${encodeURIComponent(options.searchTerm)}`;
  return `${config.base}?${[rest, term].filter(Boolean).join("&")}`;
}
