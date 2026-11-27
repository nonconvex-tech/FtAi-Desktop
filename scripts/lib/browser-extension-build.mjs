/**
 * 主进程里与 Chrome 扩展下载有关的构建常量，正式构建（scripts/build/build-electron.mjs）与开发版（scripts/dev/dev-electron.mjs）
 * 共用这一处。Chrome 扩展开不开放不在构建时决定（宿主的能力键 `@ftai/browser-extension`），这里只有下载信息：
 *
 * - `__FTAI_BROWSER_EXTENSION_DOWNLOAD_URL__`：扩展 zip 的下载目录，取环境变量 `FTAI_BROWSER_EXTENSION_DOWNLOAD_URL`（前后空白去掉）。
 *   不设或为空时是空串，这个构建的设置页不提供下载。设了就必须是 https 地址，否则构建失败：主进程拿它拼出 zip 地址交给 Chrome
 *   打开，用户随后把下载的文件装成扩展，明文地址的下载内容能在路上被换掉。
 * - `__FTAI_BROWSER_EXTENSION_VERSION__`：配套的扩展版本（apps/browser-extension/package.json 的 `version`）。设置页只引导下载
 *   这一版（`ftai-browser-extension-<版本>.zip`），已连接的扩展比它旧时提示有新版。
 */

import { createRequire } from "node:module";

const { version: EXTENSION_VERSION } = createRequire(import.meta.url)("../../apps/browser-extension/package.json");

/**
 * 校验并返回扩展的下载目录：空串表示不提供下载，其余必须是 https 地址。
 * @param {string | undefined} value - 环境变量 `FTAI_BROWSER_EXTENSION_DOWNLOAD_URL` 的值。
 */
export function browserExtensionDownloadUrl(value) {
  const directory = (value ?? "").trim();
  if (directory === "") return "";
  let url;
  try {
    url = new URL(directory);
  } catch {
    throw new Error(`FTAI_BROWSER_EXTENSION_DOWNLOAD_URL 不是合法的地址：${directory}`);
  }
  if (url.protocol !== "https:") throw new Error(`FTAI_BROWSER_EXTENSION_DOWNLOAD_URL 必须是 https 地址：${directory}`);
  return directory;
}

/**
 * esbuild `define` 里的这两项（值是 JSON 文本）。
 * @param {Record<string, string | undefined>} env - 构建时的环境变量。
 */
export function browserExtensionDefines(env = process.env) {
  return {
    __FTAI_BROWSER_EXTENSION_DOWNLOAD_URL__: JSON.stringify(browserExtensionDownloadUrl(env.FTAI_BROWSER_EXTENSION_DOWNLOAD_URL)),
    __FTAI_BROWSER_EXTENSION_VERSION__: JSON.stringify(EXTENSION_VERSION),
  };
}
