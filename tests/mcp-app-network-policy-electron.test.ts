import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "electron";
import { version as packageVersion } from "../package.json";
import {
  buildMcpAppHttpUserAgent,
  identifyOpenStreetMapTileRequest,
  installMcpAppNetworkPolicy,
} from "../apps/electron/main/mcp-app-network-policy";

const TILE_FILTER = { urls: ["https://tile.openstreetmap.org/*"] };

describe("MCP App OSM 网络策略", () => {
  const onBeforeSendHeaders = vi.fn();
  const onCompleted = vi.fn();
  // 每个用例用新的 session：请求头规则按 session 累积（见 request-headers.ts）
  let browserSession: Session;
  let consoleInfoSpy: ReturnType<typeof vi.spyOn>;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    onBeforeSendHeaders.mockReset();
    onCompleted.mockReset();
    browserSession = { webRequest: { onBeforeSendHeaders, onCompleted } } as unknown as Session;
    consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleInfoSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  it("使用稳定且可联系的原生应用 User-Agent", () => {
    expect(buildMcpAppHttpUserAgent("0.10.0 beta")).toBe(
      "FtAi-Desktop/0.10.0-beta (+https://ftai.chat)",
    );

    expect(identifyOpenStreetMapTileRequest({
      referrer: "ftai-mcp-app://2f4bc968-1a1a-4a4c-8dd4-15adf765510d/sandbox-proxy.html",
      requestHeaders: {
        "user-agent": "Mozilla/5.0 Electron/43.4.0",
        Referer: "ftai-mcp-app://2f4bc968-1a1a-4a4c-8dd4-15adf765510d/sandbox-proxy.html",
        Accept: "image/avif,image/webp,*/*",
      },
    }, buildMcpAppHttpUserAgent("0.10.0"))).toEqual({
      "user-agent": "FtAi-Desktop/0.10.0 (+https://ftai.chat)",
      Accept: "image/avif,image/webp,*/*",
    });
  });

  it("保留正常网页的真实 Referer", () => {
    expect(identifyOpenStreetMapTileRequest({
      referrer: "https://maps.example.com/view",
      requestHeaders: { Referer: "https://maps.example.com/view" },
    }, buildMcpAppHttpUserAgent("0.10.0"))).toMatchObject({
      Referer: "https://maps.example.com/view",
    });
  });

  it("启动时静默安装，仅在真实请求到达后记录诊断", () => {
    installMcpAppNetworkPolicy(browserSession);

    expect(onBeforeSendHeaders).toHaveBeenCalledWith(TILE_FILTER, expect.any(Function));
    expect(onCompleted).toHaveBeenCalledWith(TILE_FILTER, expect.any(Function));
    expect(consoleInfoSpy).not.toHaveBeenCalled();

    const listener = onBeforeSendHeaders.mock.calls[0][1];
    const callback = vi.fn();
    listener({
      url: "https://tile.openstreetmap.org/1/2/3.png",
      referrer: "",
      requestHeaders: { "User-Agent": "Electron/43.4.0" },
      resourceType: "image",
    }, callback);

    const userAgent = callback.mock.calls[0][0].requestHeaders["User-Agent"];
    expect(userAgent).toBe(`FtAi-Desktop/${packageVersion} (+https://ftai.chat)`);
    expect(userAgent).not.toContain("43.4.0");
    expect(consoleInfoSpy).toHaveBeenCalledOnce();
  });

  it("相同 HTTP 失败状态只记录一次", () => {
    installMcpAppNetworkPolicy(browserSession, "1.2.3");
    const listener = onCompleted.mock.calls[0][1];
    const failure = {
      statusCode: 403,
      statusLine: "HTTP/1.1 403 Forbidden",
      resourceType: "image",
      fromCache: false,
    };

    listener(failure);
    listener(failure);

    expect(consoleWarnSpy).toHaveBeenCalledOnce();
  });
});
