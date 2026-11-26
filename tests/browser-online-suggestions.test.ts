import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserOnlineSuggestions, suggestionEndpoint } from "../apps/electron/main/browser/browser-online-suggestions";

const request = { engine: "google", locale: "zh-CN", query: "vue" };
const response = (values = ["vue router", "vue.js"]) => new Response(JSON.stringify(["vue", values]), { headers: { "Content-Type": "application/json; charset=utf-8" } });
afterEach(() => vi.useRealTimers());
describe("在线搜索提供器", () => {
  it("三个提供器仅使用固定端点并指定语言/编码", () => {
    for (const engine of ["google", "bing", "baidu"] as const) {
      const url = new URL(suggestionEndpoint({ engine, locale: "zh-CN", query: "中文 & vue" }));
      expect(url.protocol).toBe("https:");
      expect(url.searchParams.get(engine === "google" ? "q" : engine === "bing" ? "query" : "wd")).toBe("中文 & vue");
      if (engine === "baidu") expect(url.searchParams.get("oe")).toBe("utf-8");
      else expect(url.searchParams.get(engine === "google" ? "hl" : "market")).toBe("zh-CN");
    }
  });
  it("默认关闭、非法引擎、本地路径均不发请求", async () => {
    const fetcher = vi.fn();
    expect((await new BrowserOnlineSuggestions(fetcher).query("1:a", request)).status).toBe("disabled");
    const service = new BrowserOnlineSuggestions(fetcher, () => true);
    await service.query("1:a", { ...request, engine: "https://attacker.test/" });
    await service.query("1:a", { ...request, query: "file:///tmp/private" });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("使用无凭证请求、文本去重，缓存按引擎与语言隔离", async () => {
    const fetcher = vi.fn(async () => response(["vue", "Vue Router", "vue router", "vue.js"]));
    const service = new BrowserOnlineSuggestions(fetcher, () => true);
    expect(await service.query("1:a", request)).toEqual({ status: "ok", queries: ["Vue Router", "vue.js"] });
    await service.query("1:a", request);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][1]).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store" });
    await service.query("1:a", { ...request, locale: "en-US" });
    await service.query("1:a", { ...request, engine: "bing" });
    expect(fetcher).toHaveBeenCalledTimes(3);
    service.clear();
    await service.query("1:a", request);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
  it("乱序请求和清理之后返回的响应不会复活缓存", async () => {
    let finish: ((result: Response) => void) | undefined;
    const fetcher = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; }));
    const service = new BrowserOnlineSuggestions(fetcher, () => true);
    const pending = service.query("1:a", request);
    service.clear();
    finish?.(response());
    expect((await pending).status).toBe("cancelled");
    fetcher.mockImplementation(async () => response());
    await service.query("1:a", request);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("网络超时降级，关闭开关后已完成响应也不返回建议", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    const service = new BrowserOnlineSuggestions(fetcher, () => true);
    const pending = service.query("1:a", request);
    await vi.advanceTimersByTimeAsync(1501);
    expect((await pending).status).toBe("unavailable");
    let enabled = true;
    const disabling = new BrowserOnlineSuggestions(async () => { enabled = false; return response(); }, () => enabled);
    expect((await disabling.query("1:a", request)).status).toBe("cancelled");
  });
  it("拒绝 JSONP、错误结构及超大响应", async () => {
    for (const body of ["callback([1,2])", "{}", "x".repeat(65537)]) {
      const service = new BrowserOnlineSuggestions(async () => new Response(body), () => true);
      expect((await service.query("1:a", request)).status).toBe("unavailable");
    }
  });
});

describe("响应回显校验", () => {
  const request = { engine: "google" as const, locale: "zh-CN" as const, query: "vue" };
  const service = (body: string) => new BrowserOnlineSuggestions(async () => new Response(body), () => true);

  it("回显的搜索词与本次查询不一致时丢弃整份响应", async () => {
    // 响应串了（缓存、代理或接口变更）时，把别的查询的建议挂到当前输入上是更糟的结果。
    expect((await service(JSON.stringify(["react", ["react hooks"]])).query("1:a", request)).status).toBe("unavailable");
  });

  it("回显是转义过的 Unicode 时仍能对上", async () => {
    const escaped = JSON.stringify(["\\u4e2d\\u6587", ["中文 输入法"]]);
    expect(await service(escaped).query("1:a", { ...request, query: "中文" })).toEqual({
      status: "ok",
      queries: ["中文 输入法"],
    });
  });
});
