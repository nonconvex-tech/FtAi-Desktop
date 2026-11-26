/**
 * 旧正式版保存的 FtAi 登录令牌，应宿主的请求读出（数据导入，apps/rust-host/plugins/importer/README.md「核心原则」）。
 *
 * 旧正式版的页面从 `file://` 加载，令牌存在这个源的 localStorage（`ftai-user-token`）。新版页面的源不同，读不到；
 * userData 与旧正式版是同一个目录，默认 session 的 localStorage 就是旧版那一份，所以开一个隐藏窗口在 `file://` 源上读：
 * 加载以 `file:///` 为基址的空 data URL，页面的源就是 `file://`，盘上不用放页面文件。
 * 窗口沙箱、无 preload，不许跳转与开新窗口；页面没有内容，只执行这一句读取，读完即关。
 * 开发版的 userData 是另一个目录（旧开发版的页面源也不是 `file://`），读到的是空。
 */

import { app, BrowserWindow } from "electron";

const TOKEN_KEY = "ftai-user-token";
/** 读不出就放弃，导入器下次启动再试。 */
const READ_TIMEOUT_MS = 10_000;

/** @returns 旧令牌；没有时为 null。 */
export async function readLegacyUserToken(): Promise<string | null> {
  await app.whenReady();
  const window = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  const { webContents } = window;
  webContents.on("will-navigate", (event) => { event.preventDefault(); });
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  let timer: NodeJS.Timeout | undefined;
  try {
    const read = (async () => {
      await window.loadURL("data:text/html;charset=utf-8,", { baseURLForDataURL: "file:///" });
      const value: unknown = await webContents.executeJavaScript(`localStorage.getItem(${JSON.stringify(TOKEN_KEY)})`);
      return typeof value === "string" && value.length > 0 ? value : null;
    })();
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new Error("reading the legacy login token timed out")); }, READ_TIMEOUT_MS);
    });
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
    window.destroy();
  }
}
