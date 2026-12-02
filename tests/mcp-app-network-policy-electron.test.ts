import { describe, expect, it } from "vitest";
import {
  buildMcpAppHttpUserAgent,
  identifyOpenStreetMapTileRequest,
} from "../apps/electron/main/mcp-app-network-policy";

describe("MCP App OSM 网络策略", () => {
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
});
