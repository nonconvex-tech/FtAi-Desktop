import {
  AppBridge,
  PostMessageTransport,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import { moveMcpAppNode } from "../../packages/client/app/src/client/lib/mcp-app-geometry";
import { toMcpAppJsonPayload, toMcpUiToolResult } from "../../packages/client/app/src/client/lib/mcp-app-host";
// 由 E2E 构建脚本把官方 App SDK 打包后的 View 注入为字符串。
// @ts-expect-error E2E 构建时由 esbuild virtual module 提供。
import viewScript from "virtual:mcp-app-view";

declare global {
  interface Window {
    electronAPI?: { e2eHostMarker?: () => string };
    __mcpAppE2e?: {
      proxyReadyCount: () => number;
      moveTo: (targetId: "inline-anchor" | "panel-host" | "stash") => void;
      setTheme: (theme: "light" | "dark") => void;
    };
  }
}

async function main(): Promise<void> {
document.documentElement.classList.add("dark");
localStorage.setItem("ftai-e2e-token", "host-secret");
document.body.innerHTML = `
  <main>
    <p id="host-electron"></p>
    <div id="scroll-host">
      <div id="inline-anchor">
        <section id="surface">
          <iframe id="sandbox" title="MCP App E2E"></iframe>
        </section>
      </div>
      <div id="scroll-spacer"></div>
    </div>
    <div id="panel-host"></div>
    <div id="stash"></div>
  </main>
`;

const hostElectron = document.querySelector<HTMLElement>("#host-electron");
const surface = document.querySelector<HTMLElement>("#surface");
const iframe = document.querySelector<HTMLIFrameElement>("#sandbox");
if (!hostElectron || !surface || !iframe) throw new Error("MCP App host fixture DOM is incomplete");
hostElectron.textContent = window.electronAPI?.e2eHostMarker?.() ?? "missing";
iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");

const instanceId = crypto.randomUUID();
const sandbox = new URL(`ftai-mcp-app://${instanceId}/sandbox-proxy.html`);
sandbox.searchParams.set("hostOrigin", window.location.protocol === "file:" ? "null" : window.location.origin);
sandbox.searchParams.set("csp", JSON.stringify({
  connectDomains: [],
  resourceDomains: [],
  frameDomains: [],
  baseUriDomains: [],
}));

let proxyReadyCount = 0;
const sandboxReady = new Promise<void>((resolve) => {
  const listener = (event: MessageEvent) => {
    if (
      event.source !== iframe.contentWindow
      || event.data?.method !== "ui/notifications/sandbox-proxy-ready"
    ) return;
    proxyReadyCount += 1;
    resolve();
  };
  window.addEventListener("message", listener);
});
iframe.src = sandbox.href;
await sandboxReady;

const bridge = new AppBridge(
  null,
  { name: "FtAi Desktop E2E Host", version: "1.0.0" },
  { sandbox: { csp: {} } },
  {
    hostContext: {
      theme: "dark",
      displayMode: "inline",
      availableDisplayModes: ["inline"],
      containerDimensions: { width: 640, maxHeight: 6000 },
      locale: "zh-CN",
      platform: "desktop",
    },
  },
);
const inlineAnchor = document.querySelector<HTMLElement>("#inline-anchor");
bridge.addEventListener("sizechange", ({ height }) => {
  if (typeof height === "number") {
    if (inlineAnchor) inlineAnchor.style.height = `${height}px`;
    iframe.style.height = `${height}px`;
  }
});
const initialized = new Promise<void>((resolve) => {
  bridge.addEventListener("initialized", () => resolve());
});
const target = iframe.contentWindow;
if (!target) throw new Error("MCP App sandbox window is unavailable");
await bridge.connect(new PostMessageTransport(target, target));

const escapedViewScript = String(viewScript).replaceAll("</script", "<\\/script");
await bridge.sendSandboxResourceReady({
  html: `<!doctype html>
    <html>
      <head><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}</style></head>
      <body>
        <form id="mcp-app-view" onsubmit="return false">
          <input id="mcp-form-input" aria-label="Query">
          <output id="mcp-form-result"></output>
          <span id="mcp-theme"></span>
          <span id="mcp-security"></span>
        </form>
        <script>${escapedViewScript}<\/script>
      </body>
    </html>`,
  sandbox: "allow-scripts allow-same-origin",
  csp: {},
});
await initialized;
await bridge.sendToolInput({
  arguments: toMcpAppJsonPayload(new Proxy({ query: "official-sdk-input" }, {})),
});
await bridge.sendToolResult(toMcpUiToolResult(new Proxy({
  content: [new Proxy({ type: "text" as const, text: "fallback" }, {})],
  structuredContent: new Proxy({ answer: "official-sdk-result" }, {}),
}, {})));
bridge.sendHostContextChange({ theme: "light" });

window.__mcpAppE2e = {
  proxyReadyCount: () => proxyReadyCount,
  moveTo: (targetId) => {
    const dest = document.getElementById(targetId);
    if (!dest) throw new Error(`missing target ${targetId}`);
    if (targetId === "stash") surface.dataset.parked = "true";
    else delete surface.dataset.parked;
    moveMcpAppNode(dest, surface);
  },
  setTheme: (theme) => {
    bridge.sendHostContextChange({ theme });
  },
};
}

void main();
