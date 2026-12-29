/**
 * 网页应用在窗口里的固定来源 `ftai-app://app`。
 *
 * 宿主每次启动的端口都可能不同。页面若直接用宿主地址，来源随端口变化，localStorage 等按来源存放的
 * 界面状态在每次启动、每次故障重启后都会丢。所以页面挂在自定义协议上：
 * - 入口页、启动壳、应用自己与一方插件的界面由主进程提供，不依赖宿主：入口页是我们自己的（entry-page.ts），其余是随应用分发的
 *   静态文件（scripts/lib/ui-bundle.mjs）；
 * - `/client/` 下是 Rust 宿主说的启动图（启用哪些一方插件、装了哪些第三方插件）与第三方插件的产物，带上它宿主协议的令牌
 *   转发给它，令牌不进页面；
 * - 其余路径是 TS 插件注册的 HTTP 路由（0.12 的 `ctx.webServer`），同样带上令牌转发给宿主（换一个请求头，页面自己的
 *   `Authorization` 原样交给插件），宿主据此认出是应用自己的页面（apps/rust-host/crates/host/src/server.rs 的 `plugin_web`）；
 * - 宿主协议的 WebSocket 不能经自定义协议转发，渲染进程的服务经 `hostIpc.rustEndpoint` 取到带一次性令牌的地址直连。
 */

import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { renderEntryPage } from "./entry-page";

export const APP_SCHEME = "ftai-app";
export const APP_ORIGIN = `${APP_SCHEME}://app`;
export const APP_URL = `${APP_ORIGIN}/`;

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * 入口页与静态文件不缓存：文件名不带内容哈希，开发时重建、应用升级后都要拿到新的，读本地文件也不值得缓存。
 */
const DOCUMENT_CACHE_CONTROL = "no-store";

function isEntryPagePath(pathname: string): boolean {
  return pathname === "/" || pathname === "/index.html";
}

/** 由主进程直接提供的路径（入口页与静态文件）。 */
export function isWebDocumentPath(pathname: string): boolean {
  return isEntryPagePath(pathname) || pathname.startsWith("/assets/");
}

/** 转发给 Rust 宿主的路径：启动图（`/client/events`）与第三方插件的产物。 */
export function isRustClientPath(pathname: string): boolean {
  return pathname.startsWith("/client/");
}

/** 转发的去处：宿主来源（`http://127.0.0.1:<端口>`）与主进程替页面带上的鉴权请求头（页面自己带的同名头先去掉）。 */
export interface WebHost {
  origin: string;
  credentials: Readonly<Record<string, string>>;
}

/**
 * Rust 宿主协议的地址（`ws://127.0.0.1:<端口>/ws?token=<令牌>`，见 apps/rust-host/crates/host/src/server.rs）换成转发的去处：
 * 同一端口上的 HTTP，令牌放在 `Authorization: Bearer` 里。
 */
export function rustWebHost(endpoint: string): WebHost {
  const url = new URL(endpoint);
  return { origin: `http://${url.host}`, credentials: { authorization: `Bearer ${url.searchParams.get("token") ?? ""}` } };
}

/** 插件路由的去处：同一个宿主，令牌放在 `x-ftai-app-token` 里。 */
export function rustPluginWebHost(endpoint: string): WebHost {
  const url = new URL(endpoint);
  return { origin: `http://${url.host}`, credentials: { "x-ftai-app-token": url.searchParams.get("token") ?? "" } };
}

/**
 * 提供入口页与静态文件。
 * @param request - 页面来源上的请求。
 * @param root - 静态文件的目录（{@link ActiveBundle.uiDir}）。
 */
export async function serveWebDocument(request: Request, root: string): Promise<Response> {
  if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405 });
  const url = new URL(request.url);
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return new Response(null, { status: 400 });
  }
  const directory = resolve(root);
  if (isEntryPagePath(pathname)) {
    const page = renderEntryPage();
    return new Response(request.method === "HEAD" ? null : page, {
      headers: { "content-type": MIME[".html"], "cache-control": DOCUMENT_CACHE_CONTROL },
    });
  }
  const target = resolve(directory, "." + pathname);
  if (!target.startsWith(directory + sep)) return new Response(null, { status: 403 });
  let body: Buffer;
  try {
    body = await readFile(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Response(null, { status: 404 });
    throw error;
  }
  return new Response(request.method === "HEAD" ? null : new Uint8Array(body), {
    headers: { "content-type": MIME[extname(target)] ?? "application/octet-stream", "cache-control": DOCUMENT_CACHE_CONTROL },
  });
}

/**
 * 不回传给页面的响应头：`set-cookie` 不让宿主给页面种 Cookie，鉴权只由主进程持有；
 * 其余描述的是主进程与宿主之间的连接（编码、长度与逐跳头），Chromium 看不到这条连接。
 */
const WITHHELD_RESPONSE_HEADERS = [
  "set-cookie",
  "content-encoding", "content-length",
  "transfer-encoding", "connection", "keep-alive", "te", "trailer", "upgrade", "proxy-authenticate", "proxy-authorization",
];

/** 界面插件的产物一律不缓存：读的是本地文件，不值得缓存，也不用管旧版本在 Chromium 的磁盘缓存里堆积。 */
const PLUGIN_BUNDLE_PATH = /^\/client\//;

/** 页面的这些请求头不转发：Cookie 与来源由主进程决定。主进程要加的鉴权头另外先去掉（见 {@link WebHost}）。 */
const REPLACED_REQUEST_HEADERS = ["host", "origin", "cookie", "sec-fetch-site"];

/**
 * 把页面来源上的请求带上鉴权请求头转发给宿主，保留流式响应与取消。
 * @param request - 页面来源上的请求。
 * @param host - 转发的去处，带宿主协议的令牌。
 */
export async function forwardWebRequest(request: Request, host: WebHost): Promise<Response> {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== APP_ORIGIN) return new Response(null, { status: 403 });
  const source = new URL(request.url);
  const target = new URL(host.origin);
  target.pathname = source.pathname;
  target.search = source.search;
  const headers = new Headers(request.headers);
  for (const name of REPLACED_REQUEST_HEADERS) headers.delete(name);
  // set 会替换页面自己带的同名头，页面伪造不了主进程加的鉴权
  for (const [name, value] of Object.entries(host.credentials)) headers.set(name, value);
  const response = await fetch(target, {
    method: request.method,
    headers,
    body: request.body,
    signal: request.signal,
    redirect: "manual",
    // 请求体按流转发（上传）；Node 的 fetch 要求显式声明半双工
    duplex: "half",
  } as RequestInit);
  const outgoing = new Headers(response.headers);
  for (const name of WITHHELD_RESPONSE_HEADERS) outgoing.delete(name);
  if (PLUGIN_BUNDLE_PATH.test(source.pathname)) outgoing.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers: outgoing });
}
