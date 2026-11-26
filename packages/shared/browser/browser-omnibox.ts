import { BROWSER_BLANK_URL, browserSearchUrl, extractSearchQuery, isAllowedBrowserTabUrl, resolveBrowserAddress } from "./browser-navigation";
import { matchBehavior, matchesQuery, stripUrlPrefix } from "./browser-match";
import { computeAutofill } from "./browser-autofill";
import type { VisitSearchResult, VisitSuggestion } from "./browser-visit";

export type OmniboxAction =
  | { kind: "navigate"; url: string }
  | { kind: "search"; query: string }
  | { kind: "switch"; tabId: string; surface: "side" | "bottom" };
export interface OmniboxTab { id: string; url: string; title: string; faviconUrl?: string | null; surface: "side" | "bottom" }
export interface OmniboxCandidate {
  id: string;
  kind: "visit" | "search" | "history" | "query" | "online" | "tab";
  title: string;
  detail?: string;
  faviconUrl?: string | null;
  action: OmniboxAction;
  remove?: { url: string } | { query: string };
}
export type OnlineSuggestionStatus = "ok" | "unavailable" | "cancelled" | "disabled";
export interface OnlineSuggestionResult { status: OnlineSuggestionStatus; queries: string[] }
export const normalizeSearchTerm = (value: string) => value.trim().toLowerCase();

export function addressSuggestionText(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? `${parsed.host.replace(/^www\./i, "")}${parsed.pathname === "/" && !parsed.search && !parsed.hash ? "" : parsed.pathname}${parsed.search}${parsed.hash}`
      : url;
  } catch { return url; }
}

/**
 * 方向键选中某一行时回填进地址栏的文本。
 *
 * 回填的是回车会执行的那个目标本身：网页与标签回填带协议的完整地址，搜索词回填搜索词。
 * 原始输入行例外——它的动作是由用户敲的文本解析出来的，回填解析结果会让地址栏显示用户没敲过的东西。
 * 首行补全不走这里，由地址栏按补全形态单独恢复。
 */
export function omniboxFillText(item: OmniboxCandidate, typed: string, tabs: OmniboxTab[]): string {
  if (item.id === "original") return typed;
  const { action } = item;
  if (action.kind === "navigate") return action.url;
  if (action.kind === "search") return action.query;
  // 标签在候选生成后可能已被关闭；此时回填不出可靠的地址，宁可保留用户的输入。
  return tabs.find((tab) => tab.id === action.tabId)?.url ?? typed;
}

/** 完整 URL 保留 query/hash；只使用 URL 标准化，不擅自把同站不同资源合并。 */
function canonicalUrl(url: string): string {
  try { return new URL(url).href; } catch { return url; }
}

export function isOmniboxSearch(query: string): boolean {
  const resolved = resolveBrowserAddress(query);
  return Boolean(query.trim()) && resolved === browserSearchUrl(query, "bing");
}

/** 本地路径和显式地址从联想请求边界排除；无法可靠判断普通自然语言中是否含秘密。 */
export function canRequestOnlineSuggestions(query: unknown): query is string {
  if (typeof query !== "string" || !query.trim() || query.length > 256) return false;
  const q = query.trim();
  return isOmniboxSearch(q)
    && !/[\u0000-\u001f\u007f]/.test(q)
    && !/^(?:[~/\\]|[a-z]:[\\/]|localhost(?:\b|:)|\[?[\da-f]*:[\da-f:]+\]?)/i.test(q)
    && !/(?:https?:\/\/|file:|\b(?:token|api[_-]?key|password|secret)\s*[=:]|\S+@\S+)/i.test(q);
}

/**
 * 构建候选与内联补全。
 *
 * `pinnedUrl` 是本轮按键已经确定的补全目标。补全在同步阶段就写进了输入框，若让晚到的
 * 异步结果重算，用户会看到它跳成另一个域名；更糟的是补全被撤销时无人擦掉已写入的后缀，
 * 输入框显示着 A、回车却走了退回后的首行。锁定让补全与首行在一次按键内始终一致。
 */
export function buildOmniboxCandidates(query: string, history: VisitSearchResult, tabs: OmniboxTab[], online: string[] = [], now = Date.now(), preferBestMatch = true, pinnedUrl?: string): { items: OmniboxCandidate[]; completion?: string; completionUrl?: string } {
  const q = query.trim();
  const normalized = normalizeSearchTerm(q);
  const search = isOmniboxSearch(q);
  const resolved = resolveBrowserAddress(q);
  const original: OmniboxCandidate | undefined = !q ? undefined : search
    ? { id: "original", kind: "search", title: q, action: { kind: "search", query: q } }
    : { id: "original", kind: "visit", title: q, action: { kind: "navigate", url: resolved ?? q } };
  const terms = new Set<string>([normalized]);
  const local: OmniboxCandidate[] = [];
  for (const term of history.queries) {
    const key = normalizeSearchTerm(term);
    // 上一轮的词会保留到新结果返回前，这里按当前输入再筛一遍。
    // 规则与主进程 searchVisitedQueries 的包含匹配一致，否则会先滤掉再由新结果加回来。
    if (!key || terms.has(key) || !key.includes(normalized)) continue;
    terms.add(key);
    local.push({ id: `query:${key}`, kind: "query", title: term, action: { kind: "search", query: term }, remove: { query: term } });
  }
  const urls = new Map<string, { record: VisitSuggestion; tab?: OmniboxTab }>();
  for (const record of history.urls) {
    if (!isAllowedBrowserTabUrl(record.url) || record.url === BROWSER_BLANK_URL) continue;
    // 搜索结果页已经以词条表达，无需把同一搜索再画成网页记录。
    if (extractSearchQuery(record.url)) continue;
    urls.set(canonicalUrl(record.url), { record });
  }
  // 匹配判定统一走共享的 Places 语义模块：主进程返回的历史已按 frecency 排好序，
  // 渲染层只负责在当前输入上重判「还在不在候选里」，不再自己算一套相关性分数与热度。
  const searchString = stripUrlPrefix(q);
  const matched = ([, { record }]: [string, { record: VisitSuggestion }]) => !q
    || matchesQuery({ searchString, url: record.url, title: record.title, behavior: matchBehavior.Anywhere });
  for (const tab of tabs) {
    if (!isAllowedBrowserTabUrl(tab.url) || tab.url === BROWSER_BLANK_URL) continue;
    if (q && !matchesQuery({ searchString, url: tab.url, title: tab.title, behavior: matchBehavior.Anywhere })) continue;
    const key = canonicalUrl(tab.url);
    const existing = urls.get(key);
    if (existing?.tab) continue;
    urls.set(key, { record: existing?.record ?? { ...tab, faviconUrl: tab.faviconUrl ?? undefined, visitCount: 0, lastVisitMs: now }, tab });
  }
  const webItems = [...urls.entries()].filter(matched).map(([key, { record, tab }]): OmniboxCandidate => ({
    id: `url:${key}`, kind: tab ? "tab" : "history", title: record.title || addressSuggestionText(record.url), detail: addressSuggestionText(record.url), faviconUrl: record.faviconUrl ?? tab?.faviconUrl,
    action: tab ? { kind: "switch", tabId: tab.id, surface: tab.surface } : { kind: "navigate", url: record.url },
    ...(history.urls.some((item) => canonicalUrl(item.url) === key) ? { remove: { url: record.url } } : {}),
  }));
  local.push(...webItems.filter((item) => item.kind === "tab"), ...webItems.filter((item) => item.kind !== "tab"));
  // 行内补全按 Firefox autofill 的语义算（详见 `browser-autofill.ts`）：只在单 token 输入、
  // 地址 frecency 过阈值时补，且只补到下一个斜杠为止。锁定项是本轮按键已经确定的补全目标，
  // 晚到的异步结果只能沿用它，否则补全会在用户眼前跳到另一个地址。
  const autofill = preferBestMatch ? computeAutofill(query, history, pinnedUrl) : undefined;
  let completion: string | undefined;
  if (autofill && autofill.value.length > query.length) completion = autofill.value;
  const remote: OmniboxCandidate[] = [];
  for (const term of online) {
    const key = normalizeSearchTerm(term);
    if (!key || terms.has(key)) continue;
    terms.add(key);
    remote.push({ id: `online:${key}`, kind: "online", title: term, action: { kind: "search", query: term } });
    if (remote.length === 3) break;
  }
  // 首行提升必须落到补全所依据的那一条，而不是排序结果的头一条：锁定生效时两者可能不是同一个。
  // 补全覆盖到整个地址时，补全目标就是那条历史记录本身，把它提到首行并带上页面标题；
  // 补全被截断到中间路径时首行是「补全出来的地址」——它未必对应任何一个访问过的页面，
  // 挂页面标题会误导用户，上游在这种情况下也把标题清空。
  const top = completion
    ? autofill && !autofill.truncated
      ? webItems.find((item) => item.id === `url:${canonicalUrl(autofill.matchedUrl)}`)
      : undefined
    : undefined;
  const autofillRow: OmniboxCandidate | undefined = completion && autofill?.truncated
    ? {
      id: "autofill",
      kind: "visit",
      title: addressSuggestionText(autofill.url),
      detail: addressSuggestionText(autofill.url),
      action: { kind: "navigate", url: autofill.url },
    }
    : undefined;
  const ordered = [
    ...(top ? [top] : autofillRow ? [autofillRow] : []),
    ...(original ? [original] : []),
    ...local.filter((item) => item.id !== top?.id),
  ];
  const max = q ? 8 : 6;
  return {
    items: [...ordered.slice(0, max - remote.length), ...remote].slice(0, max),
    completion,
    ...(completion && autofill ? { completionUrl: autofill.matchedUrl } : {}),
  };
}

/** 异步追加不能丢掉用户正在操作的候选；需要腾位置时移除末尾其他项。 */
export function preserveOmniboxSelection(items: OmniboxCandidate[], previous: OmniboxCandidate[], selectedId: string | null): OmniboxCandidate[] {
  const selected = previous.find((item) => item.id === selectedId);
  if (!selected) return items;
  const next = items.filter((item) => item.id !== selectedId).slice(0, 7);
  next.splice(Math.min(previous.indexOf(selected), next.length), 0, items.find((item) => item.id === selectedId) ?? selected);
  return next;
}
