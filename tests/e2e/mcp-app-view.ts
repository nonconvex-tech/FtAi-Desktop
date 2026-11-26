import { App, PostMessageTransport } from "@modelcontextprotocol/ext-apps";

async function main(): Promise<void> {
const input = document.querySelector<HTMLInputElement>("#mcp-form-input");
const result = document.querySelector<HTMLElement>("#mcp-form-result");
const security = document.querySelector<HTMLElement>("#mcp-security");
const theme = document.querySelector<HTMLElement>("#mcp-theme");

if (!input || !result || !security || !theme) throw new Error("MCP App fixture DOM is incomplete");

let topDom = "exposed";
let topToken = "exposed";
try {
  void window.top?.document;
} catch {
  topDom = "blocked";
}
try {
  void window.top?.localStorage.getItem("ftai-e2e-token");
} catch {
  topToken = "blocked";
}
security.dataset.topDom = topDom;
security.dataset.topToken = topToken;
security.dataset.electron = "electronAPI" in window ? "exposed" : "blocked";
security.dataset.parentElectron = "electronAPI" in window.parent ? "exposed" : "blocked";

// 官方 CesiumJS Host 需要在隔离 View 内支持动态表达式与 Blob Worker；两者不得扩大到宿主 origin。
try {
  security.dataset.dynamicCode = new Function("return 'allowed'")() as string;
} catch {
  security.dataset.dynamicCode = "blocked";
}
const workerUrl = URL.createObjectURL(new Blob([
  "self.postMessage('allowed')",
], { type: "text/javascript" }));
try {
  const worker = new Worker(workerUrl);
  security.dataset.blobWorker = await new Promise<string>((resolve) => {
    const timer = window.setTimeout(() => resolve("timeout"), 2_000);
    worker.addEventListener("message", (event) => {
      window.clearTimeout(timer);
      resolve(event.data === "allowed" ? "allowed" : "unexpected");
    }, { once: true });
    worker.addEventListener("error", () => {
      window.clearTimeout(timer);
      resolve("blocked");
    }, { once: true });
  });
  worker.terminate();
} finally {
  URL.revokeObjectURL(workerUrl);
}

const app = new App(
  { name: "FtAi MCP Form E2E", version: "1.0.0" },
  {},
  { autoResize: false },
);
app.ontoolinput = ({ arguments: args }) => {
  input.value = typeof args?.query === "string" ? args.query : "";
  input.dataset.received = "true";
};
app.ontoolresult = (toolResult) => {
  result.textContent = typeof toolResult.structuredContent?.answer === "string"
    ? toolResult.structuredContent.answer
    : "missing";
  result.dataset.received = "true";
};
app.onhostcontextchanged = (context) => {
  if (context.theme) theme.dataset.value = context.theme;
};
app.onteardown = async () => ({});

await app.connect(new PostMessageTransport(window.parent, window.parent));
theme.dataset.value = app.getHostContext()?.theme ?? "missing";
await app.sendSizeChanged({ height: 180 });
}

void main();
