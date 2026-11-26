export const MCP_APP_PROTOCOL_SCHEME = "ftai-mcp-app";
export const MCP_APP_SANDBOX_PATH = "/sandbox-proxy.html";

const MAX_CSP_QUERY_BYTES = 16 * 1024;
const MAX_CSP_ORIGINS_PER_DIRECTIVE = 64;
const APP_INSTANCE_HOST_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface McpAppSandboxCsp {
  connectDomains: string[];
  resourceDomains: string[];
  frameDomains: string[];
  baseUriDomains: string[];
}

function normalizeOrigins(
  value: unknown,
  options: { websocket?: boolean; wildcard?: boolean } = {},
): string[] {
  if (!Array.isArray(value) || value.length > MAX_CSP_ORIGINS_PER_DIRECTIVE) {
    throw new Error("invalid MCP App CSP origin list");
  }

  const origins = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") throw new Error("invalid MCP App CSP origin");
    const wildcardMarker = "://*.";
    const wildcardIndex = entry.indexOf(wildcardMarker);
    const wildcard = wildcardIndex >= 0;
    if (wildcard && !options.wildcard) throw new Error("MCP App CSP wildcard is not allowed");
    const candidate = wildcard
      ? `${entry.slice(0, wildcardIndex + 3)}${entry.slice(wildcardIndex + wildcardMarker.length)}`
      : entry;
    const parsed = new URL(candidate);
    const allowedScheme = parsed.protocol === "http:"
      || parsed.protocol === "https:"
      || (options.websocket && (parsed.protocol === "ws:" || parsed.protocol === "wss:"));
    if (
      !allowedScheme
      || !parsed.hostname
      || parsed.username
      || parsed.password
      || parsed.pathname !== "/"
      || parsed.search
      || parsed.hash
    ) {
      throw new Error("invalid MCP App CSP origin");
    }
    const origin = parsed.origin;
    origins.add(wildcard ? origin.replace("://", "://*.") : origin);
  }
  return [...origins].sort();
}

/** 主进程再次收紧 Renderer 传来的 CSP，避免自定义协议响应被拼入任意指令。 */
export function parseMcpAppSandboxCsp(raw: string | null): McpAppSandboxCsp {
  if (!raw) {
    return {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    };
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_CSP_QUERY_BYTES) {
    throw new Error("MCP App CSP query is too large");
  }
  const value = JSON.parse(raw) as Record<string, unknown>;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid MCP App CSP");
  }
  return {
    connectDomains: normalizeOrigins(value.connectDomains, { websocket: true, wildcard: true }),
    resourceDomains: normalizeOrigins(value.resourceDomains, { wildcard: true }),
    frameDomains: normalizeOrigins(value.frameDomains),
    baseUriDomains: normalizeOrigins(value.baseUriDomains),
  };
}

function directive(name: string, values: readonly string[], fallback: string): string {
  return `${name} ${values.length ? values.join(" ") : fallback}`;
}

/** CSP 由不可篡改的协议响应 Header 执行，并同时约束外层 Proxy 与其写入的内层文档。 */
export function buildMcpAppContentSecurityPolicy(csp: McpAppSandboxCsp): string {
  const resources = csp.resourceDomains;
  return [
    "default-src 'none'",
    directive(
      "script-src",
      ["'self'", "'unsafe-inline'", "'unsafe-eval'", "blob:", "data:", ...resources],
      "'self' 'unsafe-inline' 'unsafe-eval' blob: data:",
    ),
    directive("style-src", ["'self'", "'unsafe-inline'", "blob:", "data:", ...resources], "'self' 'unsafe-inline' blob: data:"),
    directive("connect-src", csp.connectDomains, "'none'"),
    directive("img-src", ["'self'", "data:", "blob:", ...resources], "'self' data: blob:"),
    directive("font-src", ["'self'", "data:", "blob:", ...resources], "'self' data: blob:"),
    directive("media-src", ["'self'", "data:", "blob:", ...resources], "'self' data: blob:"),
    directive("frame-src", ["'self'", ...csp.frameDomains], "'self'"),
    directive("base-uri", csp.baseUriDomains, "'self'"),
    "object-src 'none'",
    // CesiumJS 等 WebGL App 使用 Blob Worker 解码瓦片；Worker 的网络请求仍受 connect-src 约束。
    directive("worker-src", ["'self'", "blob:", ...resources], "'self' blob:"),
    "form-action 'none'",
  ].join("; ");
}

export function isValidMcpAppInstanceHost(hostname: string): boolean {
  return APP_INSTANCE_HOST_PATTERN.test(hostname);
}

export interface McpAppVendorAsset {
  /** 相对于 `dist-electron/mcp-app-vendor` 的固定路径，禁止拼入任何请求参数。 */
  readonly vendorFile: string;
  /** 开发与单测尚未执行主进程打包时，相对于仓库 `node_modules` 的固定回退路径。 */
  readonly nodeModulesFile: string;
  /** 响应 Content-Type，配合 `nosniff` 阻断浏览器类型嗅探。 */
  readonly contentType: string;
}

const KATEX_WOFF2_FONTS = [
  "KaTeX_AMS-Regular.woff2",
  "KaTeX_Caligraphic-Bold.woff2",
  "KaTeX_Caligraphic-Regular.woff2",
  "KaTeX_Fraktur-Bold.woff2",
  "KaTeX_Fraktur-Regular.woff2",
  "KaTeX_Main-Bold.woff2",
  "KaTeX_Main-BoldItalic.woff2",
  "KaTeX_Main-Italic.woff2",
  "KaTeX_Main-Regular.woff2",
  "KaTeX_Math-BoldItalic.woff2",
  "KaTeX_Math-Italic.woff2",
  "KaTeX_SansSerif-Bold.woff2",
  "KaTeX_SansSerif-Italic.woff2",
  "KaTeX_SansSerif-Regular.woff2",
  "KaTeX_Script-Regular.woff2",
  "KaTeX_Size1-Regular.woff2",
  "KaTeX_Size2-Regular.woff2",
  "KaTeX_Size3-Regular.woff2",
  "KaTeX_Size4-Regular.woff2",
  "KaTeX_Typewriter-Regular.woff2",
] as const;

/**
 * 同源离线静态库白名单：内层沙箱文档与 `ftai-mcp-app://<uuid>` 同源（`'self'`），
 * 通过精确哈希表映射只读静态文件，既让 Mermaid / ECharts / KaTeX 在离线与内网环境下
 * 无需放宽默认 CSP 即可秒开，又彻底杜绝目录穿越与任意文件读取。
 */
const MCP_APP_VENDOR_ASSETS: ReadonlyMap<string, McpAppVendorAsset> = new Map<
  string,
  McpAppVendorAsset
>([
  [
    "/vendor/mermaid.min.js",
    Object.freeze({
      vendorFile: "mermaid.min.js",
      nodeModulesFile: "mermaid/dist/mermaid.min.js",
      contentType: "text/javascript; charset=utf-8",
    }),
  ],
  [
    "/vendor/echarts.min.js",
    Object.freeze({
      vendorFile: "echarts.min.js",
      nodeModulesFile: "echarts/dist/echarts.min.js",
      contentType: "text/javascript; charset=utf-8",
    }),
  ],
  [
    "/vendor/katex.min.js",
    Object.freeze({
      vendorFile: "katex.min.js",
      nodeModulesFile: "katex/dist/katex.min.js",
      contentType: "text/javascript; charset=utf-8",
    }),
  ],
  [
    "/vendor/katex.min.css",
    Object.freeze({
      vendorFile: "katex.min.css",
      nodeModulesFile: "katex/dist/katex.min.css",
      contentType: "text/css; charset=utf-8",
    }),
  ],
  ...KATEX_WOFF2_FONTS.map((font): [string, McpAppVendorAsset] => [
    `/vendor/fonts/${font}`,
    Object.freeze({
      vendorFile: `fonts/${font}`,
      nodeModulesFile: `katex/dist/fonts/${font}`,
      contentType: "font/woff2",
    }),
  ]),
]);

export function resolveMcpAppVendorAsset(pathname: string): McpAppVendorAsset | null {
  return MCP_APP_VENDOR_ASSETS.get(pathname) ?? null;
}

/**
 * 外层 Proxy 只承担一对一消息转发：Host 与每个 App Instance 使用独立 origin，内层 View
 * 既拿不到 FtAi preload，也无法接触主 Renderer 的 DOM 或 Storage。
 */
export const MCP_APP_SANDBOX_HTML = String.raw`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>html,body{margin:0;width:100%;height:100%;min-height:0;overflow:hidden;background:transparent}iframe{display:block;width:100%;height:100%;border:0;background:transparent}</style>
</head>
<body>
<script>
(() => {
  "use strict";
  if (window.self === window.top) throw new Error("MCP App sandbox must be embedded");
  let isolatedFromHost = false;
  try {
    void window.top.location.href;
  } catch {
    isolatedFromHost = true;
  }
  if (!isolatedFromHost) throw new Error("MCP App sandbox origin is not isolated");

  const RESOURCE_READY = "ui/notifications/sandbox-resource-ready";
  const PROXY_READY = "ui/notifications/sandbox-proxy-ready";
  const PROXY_DIAGNOSTIC = "ui/notifications/sandbox-proxy-diagnostic";
  const RESERVED_PREFIX = "ui/notifications/sandbox-";
  const query = new URL(window.location.href).searchParams;
  const expectedHostOrigin = query.get("hostOrigin") || "null";
  const targetHostOrigin = expectedHostOrigin === "null" ? "*" : expectedHostOrigin;
  const ownOrigin = window.location.origin;
  const inner = document.createElement("iframe");
  inner.setAttribute("sandbox", "allow-scripts allow-same-origin");
  // 仅向同源内层转发外层已授予的剪贴板写权限：外层默认设 clipboard-write 'none' 时仍被拦截，内置可视化显式放行后方可复制 PNG/代码。
  inner.setAttribute("allow", "clipboard-write 'self'");
  document.body.appendChild(inner);

  const originMatches = (actual, expected) => expected === "null" || actual === expected;
  const methodOf = (data) => data && typeof data === "object" && typeof data.method === "string"
    ? data.method
    : "";
  const reportedDiagnostics = new Set();
  const reportDiagnostic = (phase, result, errorCode, details) => {
    const key = JSON.stringify([phase, result, errorCode, details]);
    if (reportedDiagnostics.has(key)) return;
    reportedDiagnostics.add(key);
    window.parent.postMessage({
      jsonrpc: "2.0",
      method: PROXY_DIAGNOSTIC,
      params: {
        phase,
        result,
        ...(errorCode ? { errorCode } : {}),
        ...(details || {}),
      },
    }, targetHostOrigin);
  };

  const safeBlockedSource = (value) => {
    if (typeof value !== "string") return "unknown";
    if (["inline", "eval", "blob", "data"].includes(value)) return value;
    try {
      const parsed = new URL(value);
      if (parsed.protocol === "blob:" || parsed.protocol === "data:") return parsed.protocol;
      return parsed.origin === "null" ? parsed.protocol : parsed.origin;
    } catch {
      return "other";
    }
  };

  const attachRuntimeDiagnostics = () => {
    // App 内部异常不能穿透 iframe 边界；只上报固定错误码，不回传页面内容、URL 或异常文本。
    inner.contentWindow?.addEventListener("error", () => {
      reportDiagnostic("app_runtime", "rejected", "script_error");
    });
    inner.contentWindow?.addEventListener("unhandledrejection", () => {
      reportDiagnostic("app_runtime", "rejected", "unhandled_rejection");
    });
    inner.contentWindow?.addEventListener("securitypolicyviolation", (event) => {
      const directive = /^[a-z-]{1,64}$/.test(event.effectiveDirective)
        ? event.effectiveDirective
        : "unknown";
      reportDiagnostic("app_runtime", "rejected", "csp_violation", {
        directive,
        blockedSource: safeBlockedSource(event.blockedURI),
      });
    });
  };

  let firstInnerMessageReported = false;

  window.addEventListener("message", (event) => {
    if (event.source === window.parent) {
      if (!originMatches(event.origin, expectedHostOrigin)) return;
      const method = methodOf(event.data);
      if (method === RESOURCE_READY) {
        const html = event.data && event.data.params && event.data.params.html;
        if (typeof html !== "string") return;
        const doc = inner.contentDocument || (inner.contentWindow && inner.contentWindow.document);
        if (!doc) {
          reportDiagnostic("resource_injection", "rejected", "inner_document_unavailable");
          return;
        }
        doc.open();
        doc.write(html);
        doc.close();
        // document.open() 会清理旧 Document 的监听器；必须在写入后挂载运行时诊断。
        attachRuntimeDiagnostics();
        reportDiagnostic("resource_injection", "accepted");
        return;
      }
      if (!method.startsWith(RESERVED_PREFIX) && inner.contentWindow) {
        inner.contentWindow.postMessage(event.data, "*");
      }
      return;
    }

    if (event.source === inner.contentWindow) {
      if (!originMatches(event.origin, ownOrigin)) {
        reportDiagnostic("inner_message", "rejected", "unexpected_inner_origin");
        return;
      }
      const method = methodOf(event.data);
      if (method.startsWith(RESERVED_PREFIX)) return;
      if (!firstInnerMessageReported) {
        firstInnerMessageReported = true;
        reportDiagnostic("inner_message", "accepted");
      }
      window.parent.postMessage(event.data, targetHostOrigin);
    }
  });

  window.parent.postMessage({
    jsonrpc: "2.0",
    method: PROXY_READY,
    params: {},
  }, targetHostOrigin);
})();
</script>
</body>
</html>`;
