import { test, expect, vi, beforeEach } from "vitest";

/** 代理设置存在 Rust 宿主上（核心插件 network），这里替换宿主连接，只断言宿主协议的调用与错误码的翻译。 */
const host = vi.hoisted(() => ({ request: vi.fn<(method: string, params?: unknown) => Promise<unknown>>() }));
vi.mock("@/services/rust/rust-client", async (original) => ({ ...(await original<object>()), rustRequest: host.request }));

const { RustHostError } = await import("@/services/rust/rust-client");
const { localizeNetworkProxyError, networkProxyService, NetworkProxyError, NETWORK_PROXY_ERROR_KEYS } = await import(
  "@/services/network-proxy.service"
);

beforeEach(() => {
  host.request.mockReset();
});

/** 测试用的翻译桩：直接回显键名，便于断言映射到了哪个键。 */
const echo = (key: string) => key;

const view = {
  mode: "manual",
  url: "http://127.0.0.1:7890/",
  username: "alice",
  noProxy: "localhost",
  hasPassword: true,
  systemUsesPac: false,
  socksUnsupported: false,
  resolved: [],
};

/** 宿主的稳定错误码要映射到语义化 i18n 键，原始码位留在 cause 上供排查；认不出的落到兜底键。 */
test("宿主拒绝时按错误码翻译，原始码位留在 cause 上", async () => {
  for (const code of Object.keys(NETWORK_PROXY_ERROR_KEYS)) {
    host.request.mockRejectedValueOnce(new RustHostError(code, "rejected", {}));
    const error = await networkProxyService.setConfig({ mode: "manual", url: "x", noProxy: "" }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(NetworkProxyError);
    const localized = localizeNetworkProxyError(error, echo);
    expect(localized.message).toBe(NETWORK_PROXY_ERROR_KEYS[code]);
    expect((localized as Error & { cause?: unknown }).cause).toBe(code);
  }
  host.request.mockRejectedValueOnce(new RustHostError("disconnected", "rust host connection closed"));
  const other = await networkProxyService.probe("https://example.com").catch((cause: unknown) => cause);
  expect(host.request).toHaveBeenLastCalledWith("ftaiNetwork.probe", { origin: "https://example.com" });
  expect(localizeNetworkProxyError(other, echo).message).toBe("settings.network.errors.unknown");
  expect(localizeNetworkProxyError(new Error("boom"), echo).message).toBe("settings.network.errors.unknown");
});

test("读设置原样返回宿主的结果", async () => {
  host.request.mockResolvedValueOnce(view);
  expect(await networkProxyService.config()).toStrictEqual(view);
  expect(host.request).toHaveBeenLastCalledWith("ftaiNetwork.config");
});

/**
 * 保存是整份覆盖写（宿主不与既有设置合并），漏传一个字段就是静默破坏性的——尤其是非手动模式下不生效的
 * `url`/`username`，漏传会被当作清空写回磁盘。这里锁住五个字段原样交给宿主。
 */
test("保存把五个字段原样交给宿主", async () => {
  const input = {
    mode: "system" as const,
    url: "http://127.0.0.1:7890",
    username: "alice",
    noProxy: "localhost,127.0.0.1",
    password: "s3cret",
  };
  host.request.mockResolvedValueOnce(view);
  await networkProxyService.setConfig(input);
  expect(host.request).toHaveBeenCalledWith("ftaiNetwork.setConfig", input);
});
