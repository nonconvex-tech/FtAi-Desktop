import { execFile } from "node:child_process";
import channels from "../../../../browser-extension/channels.json";
import { ExternalBrowserError } from "@shared/browser/external/protocol";
import { resolveMacAppPath } from "../../ipc/launcher.ipc";
import type { BrowserChannel } from "./channel";

export async function openChromeExtensionsPage(channel: BrowserChannel, detail = false): Promise<{ ok: true }> {
  try {
    const appPath = resolveMacAppPath({ macAppNames: ["Google Chrome.app"], macBundleIds: ["com.google.Chrome"] });
    if (!appPath) throw new Error("chrome_missing");
    const url = detail ? `chrome://extensions/?id=${channels[channel].extensionId}` : "chrome://extensions";
    // 固定 Chrome 与管理地址，既不经过默认浏览器，也不接受 Renderer 传任意 URL 或命令参数。
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/open", ["-a", appPath, url], error => error ? reject(error) : resolve());
    });
    return { ok: true };
  } catch {
    throw new ExternalBrowserError("chrome_open_failed");
  }
}

/**
 * 用 Chrome 打开正式档扩展的商店页。
 *
 * 三点约束，和 `openChromeExtensionsPage` 一致：
 * - **固定用 Chrome**（先按路径/包名解析出 Chrome，再 `open -a`），不走默认浏览器；
 * - **地址只有一个来源**：`channels.json` 的正式档 ID，在这里拼成商店地址。函数不接受任何参数，
 *   渲染进程即使传了网址也没有入口能传进来，商店地址不会出现第二个来源（这正是「打开商店页」
 *   与「打开任意网址」的区别）；
 * - 打不开时统一映射成稳定的 `chrome_open_failed`，由渲染进程按错误码翻译，主进程不写面向用户的文案。
 */
export async function openChromeWebStore(): Promise<{ ok: true }> {
  try {
    const appPath = resolveMacAppPath({ macAppNames: ["Google Chrome.app"], macBundleIds: ["com.google.Chrome"] });
    if (!appPath) throw new Error("chrome_missing");
    const url = `https://chromewebstore.google.com/detail/${channels.production.extensionId}`;
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/open", ["-a", appPath, url], error => error ? reject(error) : resolve());
    });
    return { ok: true };
  } catch {
    throw new ExternalBrowserError("chrome_open_failed");
  }
}
