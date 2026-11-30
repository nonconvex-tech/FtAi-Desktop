import { app, protocol, session, type BrowserWindow } from "electron";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { deepLinkIpc } from "@shared/ipc/deep-link";
import {
  LOCAL_FILE_PROTOCOL_HOST,
  LOCAL_FILE_PROTOCOL_SCHEME,
  localMediaMimeType,
  parseByteRangeHeader,
} from "@shared/local-media";
import { emit } from "./ipc/handle";
import {
  MCP_APP_PROTOCOL_SCHEME,
  MCP_APP_SANDBOX_HTML,
  MCP_APP_SANDBOX_PATH,
  buildMcpAppContentSecurityPolicy,
  isValidMcpAppInstanceHost,
  parseMcpAppSandboxCsp,
  resolveMcpAppVendorAsset,
  type McpAppVendorAsset,
} from "./mcp-app-sandbox";
import { installMcpAppNetworkPolicy } from "./mcp-app-network-policy";
import {
  ARTIFACT_PROTOCOL_SCHEME,
  createArtifactProtocolHandler,
  installArtifactNetworkPolicy,
} from "./artifact-sandbox";
import { APP_ORIGIN, APP_SCHEME } from "./host/web-app";

/**
 * 协议与 Deep Link 模块：
 * 注册并捕获 `ftai://` 自定义协议，处理外部调起的 Deep Link（语法见 `docs/url-schemes.md`）；
 * 同时在渲染进程内把 `ftai://local-file/<path>` 映射为带 HTTP Range / 206 流式读取的本地媒体访问，
 * 仅放行 video / audio / image 白名单 MIME，支持侧栏视频与音频零拷贝拖拽播放。
 */

const PROTOCOL_SCHEME = LOCAL_FILE_PROTOCOL_SCHEME;
const LOCAL_FILE_HOST = LOCAL_FILE_PROTOCOL_HOST;

/** 渲染进程长期不就绪时的积压上限，避免异常场景下队列无限增长。 */
const MAX_PENDING_DEEP_LINKS = 16;

/**
 * 注册自定义 scheme 的特权。标准且安全的 scheme 才会获得按 host 划分的 origin；必须在 app ready 前调用。
 *
 * 必须在 initMainSentry 之后调用：Sentry 初始化时自己注册 sentry-ipc，并代理 registerSchemesAsPrivileged，
 * 把它的 scheme 并进之后的调用。Electron 以最后一次调用为准生成渲染进程的 fetch/secure/cors 等 scheme 清单，
 * 先于 Sentry 注册的话，这些特权会被 Sentry 那次调用整体覆盖（只在启用上报的打包版里出现：页面请求宿主时报
 * 「URL scheme "ftai-app" is not supported」）。
 */
export function registerPrivilegedSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    {
      // 宿主网页应用的固定来源（见 host/web-app.ts）：页面经它请求宿主，并以流式响应、跨域直连宿主的 WebSocket
      scheme: APP_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        codeCache: true,
      },
    },
    {
      // 渲染进程内流式读取本地媒体（视频/音频/图片，支持 HTTP Range 与 stream），与系统 Deep Link 共用 scheme 互不冲突
      scheme: PROTOCOL_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
    {
      scheme: MCP_APP_PROTOCOL_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
      },
    },
    {
      scheme: ARTIFACT_PROTOCOL_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
      },
    },
  ]);
}

/**
 * 读取同源离线静态库字节内容。
 *
 * 打包态（`app.isPackaged === true`）只读 `app.asar` 内的 `dist-electron/mcp-app-vendor`，
 * 绝不回退到进程工作目录等外部路径；开发/单测/e2e 临时编译目录在尚未生成 `mcp-app-vendor` 时，
 * 允许按固定白名单回退到仓库 `node_modules`。
 */
async function readMcpAppVendorBytes(asset: McpAppVendorAsset): Promise<ArrayBuffer | null> {
  const bundledVendorDir = fileURLToPath(new URL("../mcp-app-vendor", import.meta.url));
  const candidates = [join(bundledVendorDir, asset.vendorFile)];
  if (!app.isPackaged) {
    candidates.push(
      fileURLToPath(new URL(`../../../node_modules/${asset.nodeModulesFile}`, import.meta.url)),
    );
    if (process.env.NODE_ENV === "test") {
      candidates.push(resolve(process.cwd(), "node_modules", asset.nodeModulesFile));
    }
  }
  for (const candidate of candidates) {
    try {
      const buf = await readFile(candidate);
      const out = new Uint8Array(buf.byteLength);
      out.set(buf);
      return out.buffer;
    } catch {
      // 当前候选路径不存在时继续尝试下一个受控路径
    }
  }
  return null;
}

/** 判断解码后的路径是否为绝对本地路径（POSIX / Windows 盘符 / UNC）。 */
function isAbsoluteLocalPath(filePath: string): boolean {
  return (
    filePath.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(filePath) ||
    filePath.startsWith("\\\\")
  );
}

/** 拒绝含 `..` 路径段的穿越写法，避免拼接路径绕过预期目录。 */
function hasPathTraversalSegment(filePath: string): boolean {
  return filePath.split(/[\\/]/).some((segment) => segment === "..");
}

/** 仅允许主窗口应用来源（`ftai-app://app` 与开发态 localhost）访问本地媒体协议。 */
function isAllowedLocalMediaSource(headerValue: string | null): boolean {
  if (!headerValue || headerValue === "null") return true;
  if (headerValue === APP_ORIGIN || headerValue.startsWith(`${APP_ORIGIN}/`)) return true;
  if (!app.isPackaged) {
    try {
      const parsed = new URL(headerValue);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:")
        && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

/** 把 Node ReadStream 包装成 Web ReadableStream；Chromium 拖动进度条取消旧流时自动关闭文件描述符。 */
function createLocalFileBody(
  filePath: string,
  range?: { start: number; end: number },
): ReadableStream<Uint8Array> {
  const nodeStream = range
    ? createReadStream(filePath, { start: range.start, end: range.end })
    : createReadStream(filePath);
  return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
}

export class ProtocolManager {
  private getMainWindow: () => BrowserWindow | null;

  /** 渲染进程就绪前收到的链接（冷启动、窗口重建期间）先在此积压，等前端主动拉取。 */
  private pendingDeepLinks: string[] = [];

  /** 已完成拉取的渲染进程 webContents id；窗口重建后 id 变化会自动回到积压模式。 */
  private readyWebContentsId: number | null = null;

  constructor(getMainWindow: () => BrowserWindow | null) {
    this.getMainWindow = getMainWindow;
  }

  /**
   * 注册默认协议客户端与渲染进程内的本地文件协议
   */
  register(): void {
    if (process.defaultApp) {
      if (process.argv.length >= 2) {
        app.setAsDefaultProtocolClient(PROTOCOL_SCHEME, process.execPath, [
          process.argv[1],
        ]);
      }
    } else {
      app.setAsDefaultProtocolClient(PROTOCOL_SCHEME);
    }

    // 自定义协议必须在应用就绪后注册；此处在 whenReady 回调内执行。
    protocol.handle(PROTOCOL_SCHEME, (request) =>
      this.handleProtocolRequest(request),
    );
    protocol.handle(MCP_APP_PROTOCOL_SCHEME, (request) =>
      this.handleMcpAppProtocolRequest(request),
    );
    protocol.handle(
      ARTIFACT_PROTOCOL_SCHEME,
      createArtifactProtocolHandler({ isPackaged: app.isPackaged }),
    );
    // 开发态 app.getVersion() 返回 Electron 版本；网络身份统一使用 package.json 产品版本。
    installMcpAppNetworkPolicy(session.defaultSession);
    installArtifactNetworkPolicy(session.defaultSession);
  }

  /** 为每个 App Instance 返回独立 origin 的 Sandbox Proxy 及同源只读离线库，并通过 Header 强制执行安全边界。 */
  private handleMcpAppProtocolRequest(request: Request): Response | Promise<Response> {
    const startedAt = Date.now();
    try {
      const url = new URL(request.url);
      if (
        request.method !== "GET"
        || url.protocol !== `${MCP_APP_PROTOCOL_SCHEME}:`
        || !isValidMcpAppInstanceHost(url.hostname)
      ) {
        return new Response("Not Found", { status: 404 });
      }

      if (url.pathname === MCP_APP_SANDBOX_PATH) {
        const csp = parseMcpAppSandboxCsp(url.searchParams.get("csp"));
        console.info("[McpAppSandbox] Sandbox Proxy 已创建", {
          diagnosticId: url.hostname,
          phase: "sandbox_response",
          operation: "mcp_app_sandbox_create",
          result: "accepted",
          durationMs: Date.now() - startedAt,
        });
        return new Response(MCP_APP_SANDBOX_HTML, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": buildMcpAppContentSecurityPolicy(csp),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      const vendorAsset = url.search ? null : resolveMcpAppVendorAsset(url.pathname);
      if (!vendorAsset) {
        return new Response("Not Found", { status: 404 });
      }
      return readMcpAppVendorBytes(vendorAsset).then((bytes) => {
        if (!bytes) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": vendorAsset.contentType,
            "Cache-Control": "public, max-age=3600",
            "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Resource-Policy": "same-origin",
          },
        });
      });
    } catch (error) {
      console.warn("[McpAppSandbox] 拒绝非法 Sandbox 请求", {
        phase: "sandbox_response",
        operation: "mcp_app_sandbox_create",
        result: "rejected",
        errorCode: "mcp_app_sandbox_request_invalid",
        durationMs: Date.now() - startedAt,
        url: request.url.slice(0, 512),
        error: error instanceof Error ? error.message : String(error),
      });
      return new Response("Bad Request", { status: 400 });
    }
  }

  /**
   * 处理渲染进程发起的 ftai:// 协议请求。
   * 安全与流式边界对齐 Codex `app://fs/@fs`：
   * 1. 仅放行 `local-file` 主机名与 `GET`/`HEAD`；
   * 2. 校验来源仅限主窗口，拒绝相对路径、NUL 字节与 `..` 目录穿越；
   * 3. 严格限制 MIME 白名单（仅 `video/*`、`audio/*`、`image/*`），避免泄露任意本地文件；
   * 4. 完整支持 HTTP `Range` / `206 Partial Content` / `416` 分片流式读取，保障视频拖动秒响应。
   */
  private async handleProtocolRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== `${PROTOCOL_SCHEME}:` || url.hostname !== LOCAL_FILE_HOST) {
      return new Response("Not Found", { status: 404 });
    }

    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }

    const headers = request.headers;
    if (
      headers
      && (
        !isAllowedLocalMediaSource(headers.get("origin"))
        || !isAllowedLocalMediaSource(headers.get("referer"))
      )
    ) {
      return new Response("Forbidden", { status: 403 });
    }

    let filePath: string;
    try {
      filePath = decodeURIComponent(url.pathname.slice(1));
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    if (!isAbsoluteLocalPath(filePath) || filePath.includes("\0") || hasPathTraversalSegment(filePath)) {
      return new Response("Bad Request", { status: 400 });
    }

    const mimeType = localMediaMimeType(filePath);
    if (!mimeType) {
      return new Response("Not Found", { status: 404 });
    }

    let info;
    try {
      info = await stat(filePath);
    } catch {
      return new Response("Not Found", { status: 404 });
    }
    if (!info.isFile()) {
      return new Response("Not Found", { status: 404 });
    }

    const responseHeaders = new Headers({
      "Content-Type": mimeType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (mimeType === "image/svg+xml") {
      // 防止直接打开 SVG 时执行内嵌脚本
      responseHeaders.set("Content-Security-Policy", "default-src 'none'; sandbox");
    }

    const rangeHeader = headers?.get("range");
    if (rangeHeader) {
      const parsedRange = parseByteRangeHeader(rangeHeader, info.size);
      if (!parsedRange) {
        return new Response(null, {
          status: 416,
          headers: {
            "Content-Range": `bytes */${info.size}`,
            "Accept-Ranges": "bytes",
          },
        });
      }
      const chunkLength = parsedRange.end - parsedRange.start + 1;
      responseHeaders.set("Content-Range", `bytes ${parsedRange.start}-${parsedRange.end}/${info.size}`);
      responseHeaders.set("Content-Length", String(chunkLength));
      return new Response(
        method === "HEAD" ? null : createLocalFileBody(filePath, parsedRange),
        { status: 206, headers: responseHeaders },
      );
    }

    responseHeaders.set("Content-Length", String(info.size));
    return new Response(
      method === "HEAD" || info.size === 0 ? null : createLocalFileBody(filePath),
      { status: 200, headers: responseHeaders },
    );
  }

  /**
   * 分发收到的协议 URL 至渲染进程。
   * 渲染进程尚未注册监听器时（冷启动、窗口重建）转为积压，等前端启动时主动拉取。
   *
   * 本方法只负责分发与积压，不唤起窗口：窗口的显示、恢复与创建统一由调用方
   * （index.ts 的 open-url / second-instance 分支）通过 windowManager.showMainWindow 处理，
   * 那里能覆盖窗口被隐藏或已销毁的情况，比这里的 restore + focus 更完整。
   */
  handleDeepLink(url: string): void {
    if (!url.startsWith(`${PROTOCOL_SCHEME}://`)) return;

    const win = this.getMainWindow();

    // 监听器未就位时推送会被静默丢弃，必须先积压而不是直接投递。
    if (!win || win.webContents.id !== this.readyWebContentsId) {
      if (this.pendingDeepLinks.length < MAX_PENDING_DEEP_LINKS) {
        this.pendingDeepLinks.push(url);
      }
      return;
    }

    emit(win.webContents, deepLinkIpc.received, url);
  }

  /**
   * 交出冷启动期间积压的 Deep Link，并把来源渲染进程标记为已就绪。
   * 窗口重建后新 webContents 会再次拉取，其间收到的链接继续走积压路径。
   */
  takePendingDeepLinks(webContentsId: number): string[] {
    this.readyWebContentsId = webContentsId;
    const pending = this.pendingDeepLinks;
    this.pendingDeepLinks = [];
    return pending;
  }
}
