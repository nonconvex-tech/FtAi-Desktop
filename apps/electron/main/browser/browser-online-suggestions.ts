import { session } from "electron";
import { isBrowserSearchEngineId, type BrowserSearchEngineId } from "@shared/browser/browser-navigation";
import { BROWSER_SEARCH_ENGINE_CONFIG, buildSearchEngineUrl } from "@shared/browser/browser-search-engines";
import { canRequestOnlineSuggestions, normalizeSearchTerm, type OnlineSuggestionResult } from "@shared/browser/browser-omnibox";

type RequestData = { engine: BrowserSearchEngineId; locale: "zh-CN" | "en-US"; query: string };
type SuggestionFetch = (url: string, init: RequestInit) => Promise<Response>;
const MAX_RESPONSE_BYTES = 64 * 1024;
const CACHE_TTL_MS = 5 * 60_000;

/**
 * 按引擎配置拼出联想请求地址。
 *
 * 端点、固定参数与语言参数都在 `browser-search-engines.ts` 里（数据模型照搬 Firefox 的
 * search-config-v2），这里只负责把当前查询与语言填进去。
 */
export function suggestionEndpoint({ engine, locale, query }: RequestData): string {
  return buildSearchEngineUrl(BROWSER_SEARCH_ENGINE_CONFIG[engine].suggestions, { searchTerm: query, locale });
}

/**
 * 比较响应回显的搜索词与本次查询。
 *
 * 部分引擎返回的是转义后的 Unicode 序列，直接比较会对不上，因此再按 JSON 字符串解一次；
 * 解不开就按不匹配处理。比较忽略大小写，与上游一致。
 */
function sameSearchTerm(echoed: string, query: string): boolean {
  const target = query.trim().toLowerCase();
  if (echoed.trim().toLowerCase() === target) return true;
  try {
    const decoded = JSON.parse(`"${echoed.replace(/"/g, '\\"')}"`) as unknown;
    return typeof decoded === "string" && decoded.trim().toLowerCase() === target;
  } catch {
    return false;
  }
}

async function readSuggestions(response: Response, query: string): Promise<string[]> {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) throw new Error("invalid_response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error("response_too_large");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(response.headers.get("content-type") ?? "")?.[1] ?? "utf-8";
  // 仅解析 JSON 文本，永不执行返回的 JavaScript/JSONP。
  const value: unknown = JSON.parse(new TextDecoder(charset, { fatal: true }).decode(bytes));
  if (!Array.isArray(value) || !Array.isArray(value[1])) throw new Error("invalid_response");
  // 上游会核对响应里回显的搜索词：对不上说明响应串了（缓存、代理或接口变更），
  // 这时宁可当作没有联想，也不能把别的查询的建议挂到用户当前输入上。
  if (typeof value[0] !== "string" || !sameSearchTerm(value[0], query)) throw new Error("search_term_mismatch");
  const seen = new Set([normalizeSearchTerm(query)]);
  return value[1].filter((item: unknown): item is string => {
    if (typeof item !== "string" || !item.trim() || item.length > 256 || /[\u0000-\u001f\u007f]/.test(item)) return false;
    const key = normalizeSearchTerm(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 8).map((item: string) => item.trim());
}

export class BrowserOnlineSuggestions {
  private pending = new Map<string, AbortController>();
  private cache = new Map<string, { expires: number; queries: string[] }>();
  constructor(private readonly fetcher: SuggestionFetch = (url, init) => {
    // 非持久化 Session 不继承网页登录态，沿用 Chromium 的系统/命令行网络代理配置。
    return session.fromPartition("ftai-browser-suggestions", { cache: false }).fetch(url, init);
  }, private readonly enabled: () => boolean = () => false) {}

  cancel(owner: string): void {
    this.pending.get(owner)?.abort();
    this.pending.delete(owner);
  }

  clear(): void {
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    this.cache.clear();
  }

  cancelHost(hostId: number): void {
    for (const key of this.pending.keys()) if (key.startsWith(`${hostId}:`)) this.cancel(key);
  }

  async query(owner: string, payload: unknown): Promise<OnlineSuggestionResult> {
    this.cancel(owner);
    if (!this.enabled()) return { status: "disabled", queries: [] };
    if (!payload || typeof payload !== "object") return { status: "unavailable", queries: [] };
    const data = payload as Record<string, unknown>;
    if (!isBrowserSearchEngineId(data.engine) || !["zh-CN", "en-US"].includes(String(data.locale)) || !canRequestOnlineSuggestions(data.query)) return { status: "unavailable", queries: [] };
    const request = { engine: data.engine, locale: data.locale, query: data.query.trim() } as RequestData;
    const key = JSON.stringify([request.engine, request.locale, normalizeSearchTerm(request.query)]);
    const cached = this.cache.get(key);
    if (cached && cached.expires > Date.now()) return { status: "ok", queries: [...cached.queries] };
    if (this.pending.size >= 6) return { status: "unavailable", queries: [] };
    const controller = new AbortController();
    this.pending.set(owner, controller);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 1500);
    try {
      const response = await this.fetcher(suggestionEndpoint(request), {
        signal: controller.signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
        headers: { Accept: "application/json", "Accept-Language": request.locale },
      });
      const queries = await readSuggestions(response, request.query);
      // 关闭开关/清理数据后，即使网络层已完成也不能重新填入缓存或返回词条。
      if (controller.signal.aborted || !this.enabled()) return { status: "cancelled", queries: [] };
      if (this.cache.size >= 100) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, { queries, expires: Date.now() + CACHE_TTL_MS });
      return { status: "ok", queries };
    } catch {
      return { status: controller.signal.aborted && !timedOut ? "cancelled" : "unavailable", queries: [] };
    } finally {
      clearTimeout(timer);
      if (this.pending.get(owner) === controller) this.pending.delete(owner);
    }
  }
}
