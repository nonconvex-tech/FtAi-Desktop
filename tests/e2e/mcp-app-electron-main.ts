import { app, BrowserWindow } from "electron";
import { ProtocolManager } from "../../apps/electron/main/protocol.js";

const rendererPath = process.env.FTAI_MCP_APP_E2E_RENDERER_PATH;
const preloadPath = process.env.FTAI_MCP_APP_E2E_PRELOAD_PATH;
const userDataPath = process.env.FTAI_MCP_APP_E2E_USER_DATA_PATH;
if (!rendererPath || !preloadPath || !userDataPath) {
  throw new Error("mcp_app_e2e_environment_missing");
}

app.setPath("userData", userDataPath);
let window: BrowserWindow | null = null;
const protocolManager = new ProtocolManager(() => window);

void app.whenReady().then(async () => {
  if (process.platform === "darwin") app.dock?.hide();
  protocolManager.register();
  window = new BrowserWindow({
    width: 800,
    height: 600,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });
  await window.loadFile(rendererPath);
});

app.on("window-all-closed", () => app.quit());
