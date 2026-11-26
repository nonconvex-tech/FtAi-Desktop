import { describe, expect, it } from "vitest";
import {
  MCP_APP_SANDBOX_HTML,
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

  it("Proxy 只转发匹配 source 的非保留消息", () => {
    expect(MCP_APP_SANDBOX_HTML).toContain("event.source === window.parent");
    expect(MCP_APP_SANDBOX_HTML).toContain("event.source === inner.contentWindow");
    expect(MCP_APP_SANDBOX_HTML).toContain("method.startsWith(RESERVED_PREFIX)");
    expect(MCP_APP_SANDBOX_HTML).toContain('sandbox", "allow-scripts allow-same-origin');
  });

  it("Proxy 为内层 View 提供可解析的 100% 高度基准", () => {
    expect(MCP_APP_SANDBOX_HTML).toContain(
      "html,body{margin:0;width:100%;height:100%;min-height:0;overflow:hidden",
    );
    expect(MCP_APP_SANDBOX_HTML).toContain(
      "iframe{display:block;width:100%;height:100%;border:0",
    );
  });

  it("Proxy 只上报固定沙箱诊断字段，不泄露 App 内容", () => {
    expect(MCP_APP_SANDBOX_HTML).toContain("ui/notifications/sandbox-proxy-diagnostic");
    expect(MCP_APP_SANDBOX_HTML).toContain('reportDiagnostic("resource_injection", "accepted")');
    expect(MCP_APP_SANDBOX_HTML).toContain('reportDiagnostic("app_runtime", "rejected", "script_error")');
    expect(MCP_APP_SANDBOX_HTML).not.toContain("event.message");
    expect(MCP_APP_SANDBOX_HTML).not.toContain("event.reason");
    expect(MCP_APP_SANDBOX_HTML).toContain("reportedDiagnostics");
    expect(MCP_APP_SANDBOX_HTML).toContain("blockedSource");
  });

  it("Proxy 不阻断原生滚动链，也不拦截滚轮走跨框转发", () => {
    expect(MCP_APP_SANDBOX_HTML).not.toContain("overscroll-behavior:none");
    expect(MCP_APP_SANDBOX_HTML).not.toContain("ui/notifications/sandbox-proxy-wheel");
    expect(MCP_APP_SANDBOX_HTML).not.toContain("canScrollElementOnAxis");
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
