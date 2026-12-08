import { execFile } from "node:child_process";
import channels from "../../../../browser-extension/channels.json";
import { ExternalBrowserError } from "@shared/browser/external/protocol";
import { resolveMacAppPath } from "../../ipc/launcher.ipc";
import type { BrowserChannel } from "./channel";

/**
 * 本机 Google Chrome 应用的路径，找不到时为 null。打开 Chrome 页面、外部安装判断有没有 Chrome、重启 Chrome 都用它，
 * 几处对「本机的 Chrome」的理解才一致。
 */
export function findChromeApp(): string | null {
  return resolveMacAppPath({ macAppNames: ["Google Chrome.app"], macBundleIds: ["com.google.Chrome"] });
}

export async function openChromeExtensionsPage(channel: BrowserChannel, detail = false): Promise<{ ok: true }> {
  try {
    const appPath = findChromeApp();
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
 * 把 Chrome 调到前台（画中画里点 Chrome 卡片）：只 `open -a` 激活应用、不带地址，不新开窗口与标签；Chrome 没开时会打开它。
 * 扩展没有切换标签的命令，所以切不到被操作的那个标签。找不到或打不开 Chrome 统一报 `chrome_open_failed`。
 */
export async function focusChrome(): Promise<{ ok: true }> {
  try {
    const appPath = findChromeApp();
    if (!appPath) throw new Error("chrome_missing");
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/open", ["-a", appPath], error => error ? reject(error) : resolve());
    });
    return { ok: true };
  } catch {
    throw new ExternalBrowserError("chrome_open_failed");
  }
}

/** 正式档扩展的 Chrome 应用商店详情页地址（唯一来源：`channels.json` 的正式档 ID）。 */
export function chromeWebStoreUrl(): string {
  return `https://chromewebstore.google.com/detail/${channels.production.extensionId}`;
}

/**
 * 用 Chrome 打开正式档扩展的 Chrome 应用商店页。
 *
 * 约束同 `openChromeExtensionsPage`：
 * - **固定用 Chrome** 打开（先按路径/包名解析出 Chrome，再 `open -a`），不走默认浏览器；
 * - **地址只有一个来源**：`channels.json` 的正式档 ID，不接受外部参数；
 * - 打不开时统一映射成稳定的 `chrome_open_failed`，由渲染进程按错误码翻译。
 */
export async function openChromeWebStore(): Promise<{ ok: true }> {
  try {
    const appPath = findChromeApp();
    if (!appPath) throw new Error("chrome_missing");
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/open", ["-a", appPath, chromeWebStoreUrl()], error => error ? reject(error) : resolve());
    });
    return { ok: true };
  } catch {
    throw new ExternalBrowserError("chrome_open_failed");
  }
}

/** 配套版本扩展 zip 的地址：下载目录末尾多出的一个 `/` 去掉，避免拼出 `//`。 */
export function extensionDownloadUrl(directory: string, version: string): string {
  return `${directory.replace(/\/$/, "")}/ftai-browser-extension-${version}.zip`;
}

/**
 * 用 Chrome 打开配套版本的扩展 zip（无法访问 Chrome 应用商店时的离线直装兜底，下载后在开发者模式下拖进 `chrome://extensions`）。
 *
 * 约束同 `openChromeExtensionsPage`：
 * - **固定用 Chrome** 打开（先解析出 Chrome，再 `open -a`），不走默认浏览器：下载完要从 Chrome 的下载气泡直接拖进扩展页；
 * - **地址只有一个来源**：构建时注入的下载目录与配套版本，由调用方（主进程）给出，渲染进程没有入口传地址；
 * - 打不开时统一映射成 `chrome_open_failed`，由渲染进程按错误码翻译。
 */
export async function openExtensionDownload(directory: string, version: string): Promise<{ ok: true }> {
  try {
    const appPath = findChromeApp();
    if (!appPath) throw new Error("chrome_missing");
    const url = extensionDownloadUrl(directory, version);
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/open", ["-a", appPath, url], error => error ? reject(error) : resolve());
    });
    return { ok: true };
  } catch {
    throw new ExternalBrowserError("chrome_open_failed");
  }
}
