import type { Session } from "electron";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_SCHEME } from "./host/web-app";
import { resolveMcpAppVendorAsset, type McpAppVendorAsset } from "./mcp-app-sandbox";

/** 文档产物隔离协议：每个产物实例独占一个 origin（`ftai-artifact://<uuid>/...`）。 */
export const ARTIFACT_PROTOCOL_SCHEME = "ftai-artifact";

const ARTIFACT_UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const BLOB_FILENAME_PATTERN =
  /^[a-f0-9]{64}\.(png|jpg|jpeg|webp|gif|svg|woff2|woff|ttf|otf)$/;

const FONT_FILENAME_PATTERN =
  /^[A-Za-z0-9._-]+\.(woff2|woff|ttf|otf)$/;

const WINDOWS_RESERVED_SEGMENT = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export interface ArtifactStageAsset {
  readonly file: string;
  readonly devRelPath: string;
  readonly contentType: string;
  readonly isHtml: boolean;
}

/** 固定白名单映射各产物类型的舞台运行时文件，避免请求路径被拼接成任意文件读取。 */
const ARTIFACT_STAGE_ASSETS: ReadonlyMap<string, ArtifactStageAsset> = new Map<
  string,
  ArtifactStageAsset
>([
  [
    "/_stage/stage.html",
    Object.freeze({
      file: "stage.html",
      devRelPath: "packages/plugins/artifacts/src/types/slides/runtime/stage.html",
      contentType: "text/html; charset=utf-8",
      isHtml: true,
    }),
  ],
  [
    "/_stage/stage.js",
    Object.freeze({
      file: "stage.js",
      devRelPath: "packages/plugins/artifacts/src/types/slides/runtime/stage.js",
      contentType: "text/javascript; charset=utf-8",
      isHtml: false,
    }),
  ],
  [
    "/_stage/print.html",
    Object.freeze({
      file: "print.html",
      devRelPath: "packages/plugins/artifacts/src/types/slides/runtime/print.html",
      contentType: "text/html; charset=utf-8",
      isHtml: true,
    }),
  ],
  [
    "/_stage/doc-view.html",
    Object.freeze({
      file: "doc-view.html",
      devRelPath: "packages/plugins/artifacts/src/types/document/runtime/doc-view.html",
      contentType: "text/html; charset=utf-8",
      isHtml: true,
    }),
  ],
  [
    "/_stage/doc-view.js",
    Object.freeze({
      file: "doc-view.js",
      devRelPath: "packages/plugins/artifacts/src/types/document/runtime/doc-view.js",
      contentType: "text/javascript; charset=utf-8",
      isHtml: false,
    }),
  ],
  [
    "/_stage/doc-print.html",
    Object.freeze({
      file: "doc-print.html",
      devRelPath: "packages/plugins/artifacts/src/types/document/runtime/doc-print.html",
      contentType: "text/html; charset=utf-8",
      isHtml: true,
    }),
  ],
  [
    "/_stage/doc-themes.css",
    Object.freeze({
      file: "doc-themes.css",
      devRelPath: "packages/plugins/artifacts/src/types/document/runtime/doc-themes.css",
      contentType: "text/css; charset=utf-8",
      isHtml: false,
    }),
  ],
  [
    "/_stage/markdown-it.umd.min.js",
    Object.freeze({
      file: "markdown-it.umd.min.js",
      devRelPath: "node_modules/markdown-it/dist/browser/markdown-it.umd.min.js",
      contentType: "text/javascript; charset=utf-8",
      isHtml: false,
    }),
  ],
]);

export type ArtifactResolvedRoute =
  | { readonly kind: "stage"; readonly asset: ArtifactStageAsset }
  | { readonly kind: "vendor"; readonly asset: McpAppVendorAsset }
  | { readonly kind: "font"; readonly fileName: string; readonly contentType: string }
  | { readonly kind: "project"; readonly relativePath: string; readonly contentType: string }
  | { readonly kind: "blob"; readonly fileName: string; readonly contentType: string };

export function isValidArtifactId(hostname: string): boolean {
  return ARTIFACT_UUID_V4_PATTERN.test(hostname);
}

/**
 * 严格的零外网 CSP：
 * - 允许产物沙箱内的同源脚本、样式、数据图表和内联代码自由发挥（Open 模式）；
 * - 彻底阻断公网 http(s)/ws(s) 请求、插件对象与表单外泄；
 * - 仅允许被应用主页（`ftai-app://app`）或同源嵌套。
 */
export function buildArtifactContentSecurityPolicy(): string {
  return [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "media-src 'self' blob:",
    `frame-ancestors ${APP_SCHEME}://app 'self'`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/** 与 Rust 宿主 `data_home()` 保持一致的托管根目录：`$FTAI_HOST_HOME/artifacts`。 */
export function getArtifactsRootDir(): string {
  const hostHome = process.env.FTAI_HOST_HOME?.trim() || join(homedir(), ".ftai", "harness");
  return join(hostHome, "artifacts");
}

export function mimeTypeForArtifactFile(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".md":
    case ".markdown":
      return "text/markdown; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".woff2":
      return "font/woff2";
    case ".woff":
      return "font/woff";
    case ".ttf":
      return "font/ttf";
    case ".otf":
      return "font/otf";
    default:
      return "application/octet-stream";
  }
}

/**
 * 校验并规范化 `/project/<path>` 下的相对路径。
 * 拒绝目录穿越、反斜杠、控制字符、空段与 Windows 保留文件名，确保跨平台安全边界一致。
 */
export function normalizeArtifactProjectPath(rawSubpath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSubpath);
  } catch {
    return null;
  }
  if (!decoded || decoded.startsWith("/") || decoded.includes("\\") || /[\u0000-\u001f\u007f]/.test(decoded)) {
    return null;
  }
  const segments = decoded.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || WINDOWS_RESERVED_SEGMENT.test(segment)) {
      return null;
    }
  }
  return segments.join("/");
}

/**
 * 将 `ftai-artifact://<artifactId><pathname>` 解析为受控路由分类。
 * 未命中白名单或存在任何非法路径特征时返回 null（由协议处理器回 404）。
 */
export function resolveArtifactRoute(pathname: string): ArtifactResolvedRoute | null {
  const stageAsset = ARTIFACT_STAGE_ASSETS.get(pathname);
  if (stageAsset) {
    return { kind: "stage", asset: stageAsset };
  }

  if (pathname.startsWith("/_vendor/")) {
    // 复用主进程已打包的离线静态库白名单（echarts / mermaid / katex 及字体）。
    const mapped = `/vendor/${pathname.slice("/_vendor/".length)}`;
    const vendorAsset = resolveMcpAppVendorAsset(mapped);
    if (!vendorAsset) return null;
    return { kind: "vendor", asset: vendorAsset };
  }

  if (pathname.startsWith("/_fonts/")) {
    const fileName = pathname.slice("/_fonts/".length);
    if (!FONT_FILENAME_PATTERN.test(fileName)) return null;
    return {
      kind: "font",
      fileName,
      contentType: mimeTypeForArtifactFile(fileName),
    };
  }

  if (pathname.startsWith("/_blob/")) {
    const fileName = pathname.slice("/_blob/".length);
    if (!BLOB_FILENAME_PATTERN.test(fileName)) return null;
    return {
      kind: "blob",
      fileName,
      contentType: mimeTypeForArtifactFile(fileName),
    };
  }

  if (pathname.startsWith("/project/")) {
    const relativePath = normalizeArtifactProjectPath(pathname.slice("/project/".length));
    if (!relativePath) return null;
    return {
      kind: "project",
      relativePath,
      contentType: mimeTypeForArtifactFile(relativePath),
    };
  }

  return null;
}

/** 二次校验解析出的真实磁盘路径确实位于目标根目录下，防止符号链接逃逸。 */
function resolveInsideDirectory(rootDir: string, relativePath: string): string | null {
  const normalizedRoot = resolve(rootDir);
  const candidate = resolve(normalizedRoot, normalize(relativePath));
  if (candidate !== normalizedRoot && !candidate.startsWith(normalizedRoot + sep)) {
    return null;
  }
  try {
    const realRoot = realpathSync(normalizedRoot);
    const realCandidate = realpathSync(candidate);
    if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) {
      return null;
    }
    return realCandidate;
  } catch {
    return null;
  }
}

async function readFirstAvailable(candidates: readonly string[]): Promise<ArrayBuffer | null> {
  for (const candidate of candidates) {
    try {
      const buf = await readFile(candidate);
      const out = new Uint8Array(buf.byteLength);
      out.set(buf);
      return out.buffer;
    } catch {
      // 尝试下一个受控候选路径
    }
  }
  return null;
}

async function readStageBytes(asset: ArtifactStageAsset, isPackaged: boolean): Promise<ArrayBuffer | null> {
  const bundledDir = fileURLToPath(new URL("../artifact-stage", import.meta.url));
  const candidates = [join(bundledDir, asset.file)];
  if (!isPackaged) {
    candidates.push(
      fileURLToPath(new URL(`../../../${asset.devRelPath}`, import.meta.url)),
      // 商业装配仓中 node_modules 位于子模块上层目录
      fileURLToPath(new URL(`../../../../${asset.devRelPath}`, import.meta.url)),
    );
    if (process.env.NODE_ENV === "test") {
      candidates.push(
        resolve(process.cwd(), asset.devRelPath),
        resolve(process.cwd(), "upstream", asset.devRelPath),
      );
    }
  }
  return readFirstAvailable(candidates);
}

async function readVendorBytes(asset: McpAppVendorAsset, isPackaged: boolean): Promise<ArrayBuffer | null> {
  const bundledVendorDir = fileURLToPath(new URL("../mcp-app-vendor", import.meta.url));
  const candidates = [join(bundledVendorDir, asset.vendorFile)];
  if (!isPackaged) {
    candidates.push(
      fileURLToPath(new URL(`../../../node_modules/${asset.nodeModulesFile}`, import.meta.url)),
    );
    if (process.env.NODE_ENV === "test") {
      candidates.push(resolve(process.cwd(), "node_modules", asset.nodeModulesFile));
    }
  }
  return readFirstAvailable(candidates);
}

async function readFontBytes(fileName: string): Promise<ArrayBuffer | null> {
  const bundledDir = fileURLToPath(new URL("../artifact-fonts", import.meta.url));
  return readFirstAvailable([join(bundledDir, fileName)]);
}

export interface ArtifactProtocolHandlerOptions {
  /** 测试或隔离环境可覆写托管根目录；默认读取 `$FTAI_HOST_HOME/artifacts`。 */
  readonly getArtifactsRoot?: () => string;
  /** 打包态只读随包产物，不回退到源码目录或 `node_modules`。 */
  readonly isPackaged?: boolean;
}

/**
 * 构造 `ftai-artifact://` 只读协议处理器，供默认会话（主窗口舞台 iframe）与隐藏打印窗口共享。
 */
export function createArtifactProtocolHandler(
  options: ArtifactProtocolHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const getRoot = options.getArtifactsRoot ?? getArtifactsRootDir;
  const isPackaged = options.isPackaged ?? false;

  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      if (
        request.method !== "GET"
        || url.protocol !== `${ARTIFACT_PROTOCOL_SCHEME}:`
        || !isValidArtifactId(url.hostname)
      ) {
        return new Response("Not Found", { status: 404 });
      }

      const route = resolveArtifactRoute(url.pathname);
      if (!route) {
        return new Response("Not Found", { status: 404 });
      }

      let bytes: ArrayBuffer | null = null;
      let contentType = "application/octet-stream";
      let cacheControl = "no-store";
      let attachCsp = false;

      if (route.kind === "stage") {
        bytes = await readStageBytes(route.asset, isPackaged);
        contentType = route.asset.contentType;
        attachCsp = route.asset.isHtml;
      } else if (route.kind === "vendor") {
        bytes = await readVendorBytes(route.asset, isPackaged);
        contentType = route.asset.contentType;
        cacheControl = "public, max-age=3600";
      } else if (route.kind === "font") {
        bytes = await readFontBytes(route.fileName);
        contentType = route.contentType;
        cacheControl = "public, max-age=3600";
      } else if (route.kind === "blob") {
        const blobsDir = join(getRoot(), url.hostname, "blobs");
        const realPath = resolveInsideDirectory(blobsDir, route.fileName);
        if (realPath) bytes = await readFirstAvailable([realPath]);
        contentType = route.contentType;
        cacheControl = "public, max-age=3600";
      } else if (route.kind === "project") {
        const projectDir = join(getRoot(), url.hostname, "project");
        const realPath = resolveInsideDirectory(projectDir, route.relativePath);
        if (realPath) bytes = await readFirstAvailable([realPath]);
        contentType = route.contentType;
      }

      if (!bytes) {
        return new Response("Not Found", { status: 404 });
      }

      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "Cache-Control": cacheControl,
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      };
      if (attachCsp) {
        headers["Content-Security-Policy"] = buildArtifactContentSecurityPolicy();
      }
      return new Response(bytes, { status: 200, headers });
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
  };
}

/**
 * 零外网兜底策略：拦截任何来自 `ftai-artifact://` 来源的公网 HTTP/WebSocket 请求。
 * 即使未来出现绕过 CSP 的边界情况，主进程网络层仍会硬拒绝所有外部连接。
 */
export function installArtifactNetworkPolicy(browserSession: Session): void {
  const artifactOriginPrefix = `${ARTIFACT_PROTOCOL_SCHEME}://`;
  browserSession.webRequest.onBeforeRequest(
    { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
    (details, callback) => {
      const fromReferrer = typeof details.referrer === "string" && details.referrer.startsWith(artifactOriginPrefix);
      const fromPageUrl = (() => {
        try {
          return details.webContents?.getURL().startsWith(artifactOriginPrefix) ?? false;
        } catch {
          return false;
        }
      })();
      if (fromReferrer || fromPageUrl) {
        console.warn("[ArtifactSandbox] 拦截沙箱外网请求", {
          resourceType: details.resourceType,
          targetHost: (() => {
            try {
              return new URL(details.url).host;
            } catch {
              return "invalid";
            }
          })(),
        });
        callback({ cancel: true });
        return;
      }
      callback({});
    },
  );
}
