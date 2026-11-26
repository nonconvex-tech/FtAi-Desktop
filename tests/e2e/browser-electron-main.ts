import { app, BrowserWindow } from "electron";
import { BrowserStorageManager } from "../../apps/electron/main/browser/browser-storage.js";
import { BrowserFoundationManager } from "../../apps/electron/main/browser/browser-foundation.js";
import { BrowserGuestManager } from "../../apps/electron/main/browser/browser-guest-manager.js";
import { BrowserAgentController } from "../../apps/electron/main/browser/browser-agent-controller.js";
import { registerBrowserGuestIpc } from "../../apps/electron/main/ipc/browser-guest.ipc.js";
import { handle } from "../../apps/electron/main/ipc/handle.js";
import { appIpc } from "../../packages/shared/ipc/app.js";
import { getPreferencesStore, registerPreferencesIpc } from "../../apps/electron/main/ipc/preferences.ipc.js";
import { BrowserOnlineSuggestions } from "../../apps/electron/main/browser/browser-online-suggestions.js";

const rendererPath = process.env.FTAI_BROWSER_E2E_RENDERER_PATH;
const preloadPath = process.env.FTAI_BROWSER_E2E_PRELOAD_PATH;
const userDataPath = process.env.FTAI_BROWSER_E2E_USER_DATA_PATH;
const initialUrl = process.env.FTAI_BROWSER_E2E_INITIAL_URL ?? "about:blank";
const enableMenu = process.env.FTAI_BROWSER_E2E_ENABLE_MENU === "true";
const headless = process.env.FTAI_BROWSER_E2E_HEADLESS !== "false";
/** Agent 命令时限，压到 3 秒让「截不到就报错」这条用例跑得完。 */
const AGENT_TIMEOUT_MS = 3_000;

if (!rendererPath || !preloadPath || !userDataPath) {
  throw new Error("browser_e2e_environment_missing");
}

app.setPath("userData", userDataPath);

void app.whenReady().then(async () => {
  // ElectronApplication 没有浏览器式 headless 模式；隐藏窗口并关闭后台节流，
  // 既保留真实 WebView 合成/输入链路，也不会抢占本机用户的前台窗口。
  if (headless && process.platform === "darwin") app.dock?.hide();
  const foundation = new BrowserFoundationManager(new BrowserStorageManager(userDataPath));
  const guestManager = new BrowserGuestManager(foundation);
  handle(appIpc.getVersion, () => app.getVersion());
  // Guest 相关的通道用产品代码那份注册，别在这里照抄一遍：漏掉新增通道时 Renderer 会在
  // createWebview 里直接抛错，连 <webview> 都建不出来，e2e 只会报"没有 Guest"，看不出是谁少了。
  let suggestionRequests = 0;
  // 只替换不稳定的公网响应；前端、防抖、IPC 校验、提供器解析与偏好开关均走产品代码。
  const online = new BrowserOnlineSuggestions(async (endpoint, init) => {
    suggestionRequests += 1;
    const url = new URL(endpoint);
    const query = url.searchParams.get("q") ?? url.searchParams.get("query") ?? url.searchParams.get("wd");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 80);
      init.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
    });
    return new Response(JSON.stringify([query, ["vue.js", "vue router", "中文联想"]]), { headers: { "Content-Type": "application/json; charset=utf-8" } });
  }, () => getPreferencesStore().get("browser:online-suggestions", false) === true);
  registerBrowserGuestIpc(guestManager, online);
  // 测试专用读数不注册 IPC 通道：preload 只放行契约登记的通道，用例经 electronApp.evaluate 在主进程侧读取。
  (globalThis as { __ftaiE2ESuggestionCount?: () => number }).__ftaiE2ESuggestionCount = () => suggestionRequests;
  // Agent 截图走产品代码那份控制器，只把时限压短：真实 20 秒会顶满 Playwright 的用例上限，
  // 而这条路径要验的是「到点返回」而不是「等够 20 秒」。
  // 挂到全局供 Playwright 从主进程侧直接驱动：这条用例验的是控制器本身，不经 Renderer
  (globalThis as { __ftaiE2EAgent?: BrowserAgentController }).__ftaiE2EAgent = (
    new BrowserAgentController(guestManager, { cdpCommandTimeoutMs: AGENT_TIMEOUT_MS })
  );
  registerPreferencesIpc();

  const window = new BrowserWindow({
    width: 980,
    height: 720,
    show: !headless,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: true,
      backgroundThrottling: false,
    },
  });
  guestManager.attachToHost(window.webContents);
  await window.loadFile(rendererPath, { query: { url: initialUrl, menu: enableMenu ? "1" : undefined } });
});

app.on("window-all-closed", () => app.quit());
