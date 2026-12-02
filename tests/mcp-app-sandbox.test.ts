import { describe, expect, it } from "vitest";
import {
  buildMcpAppContentSecurityPolicy,
  isValidMcpAppInstanceHost,
  parseMcpAppSandboxCsp,
  resolveMcpAppVendorAsset,
} from "../apps/electron/main/mcp-app-sandbox";

describe("MCP App Sandbox", () => {
  it("默认使用失败关闭的网络与权限策略", () => {
    const policy = buildMcpAppContentSecurityPolicy(parseMcpAppSandboxCsp(null));

    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("worker-src 'self' blob:");
    expect(policy).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:");
    expect(policy).toContain("form-action 'none'");
  });

  it("只接受规范化的 CSP origin 并保留 resource wildcard", () => {
    const csp = parseMcpAppSandboxCsp(JSON.stringify({
      connectDomains: [
        "wss://events.example.com",
        "https://api.example.com",
        "https://*.openstreetmap.org",
      ],
      resourceDomains: ["https://*.cdn.example.com"],
      frameDomains: [],
      baseUriDomains: [],
    }));

    expect(csp.connectDomains).toEqual([
      "https://*.openstreetmap.org",
      "https://api.example.com",
      "wss://events.example.com",
    ]);
    expect(csp.resourceDomains).toEqual(["https://*.cdn.example.com"]);
    expect(buildMcpAppContentSecurityPolicy(csp)).toContain(
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: https://*.cdn.example.com",
    );
  });

  it("拒绝可注入 CSP 指令的 origin", () => {
    expect(() => parseMcpAppSandboxCsp(JSON.stringify({
      connectDomains: ["https://api.example.com; script-src *"],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    }))).toThrow();
  });

  it("按 UUID v4 host 隔离 App Instance", () => {
    expect(isValidMcpAppInstanceHost("2f4bc968-1a1a-4a4c-8dd4-15adf765510d")).toBe(true);
    expect(isValidMcpAppInstanceHost("shared-origin")).toBe(false);
  });

  it("仅放行固定白名单内的同源离线静态库，拒绝目录穿越与未知文件", () => {
    expect(resolveMcpAppVendorAsset("/vendor/mermaid.min.js")).toMatchObject({
      vendorFile: "mermaid.min.js",
      contentType: "text/javascript; charset=utf-8",
    });
    expect(resolveMcpAppVendorAsset("/vendor/echarts.min.js")).toMatchObject({
      vendorFile: "echarts.min.js",
      contentType: "text/javascript; charset=utf-8",
    });
    expect(resolveMcpAppVendorAsset("/vendor/katex.min.js")).toMatchObject({
      vendorFile: "katex.min.js",
      contentType: "text/javascript; charset=utf-8",
    });
    expect(resolveMcpAppVendorAsset("/vendor/katex.min.css")).toMatchObject({
      vendorFile: "katex.min.css",
      contentType: "text/css; charset=utf-8",
    });
    expect(resolveMcpAppVendorAsset("/vendor/fonts/KaTeX_Main-Regular.woff2")).toMatchObject({
      vendorFile: "fonts/KaTeX_Main-Regular.woff2",
      contentType: "font/woff2",
    });

    expect(resolveMcpAppVendorAsset("/vendor/../main/index.js")).toBeNull();
    expect(resolveMcpAppVendorAsset("/vendor/%2e%2e/main/index.js")).toBeNull();
    expect(resolveMcpAppVendorAsset("/vendor/unknown.js")).toBeNull();
    expect(resolveMcpAppVendorAsset("/vendor/fonts/KaTeX_Main-Regular.ttf")).toBeNull();
  });
});
