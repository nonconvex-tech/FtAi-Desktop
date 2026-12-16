import { call, desktopPlatform, hasDesktopBridge } from "@/lib/ipc";
import { shellIpc } from "@shared/ipc/shell";
import { appIpc } from "@shared/ipc/app";
import { FTAI_BASE_URL } from "@/services/ftai-base-url";

/** FTAI 网站的账号管理页，在系统浏览器里打开（只是地址，不发请求）。 */
export const FTAI_ACCOUNT_MANAGEMENT_URL = `${FTAI_BASE_URL}/pro/my`;
const EXTERNAL_RESOURCE_HANDOFF_CLASS = "external-resource-handoff";
let externalResourceHandoffTimer: ReturnType<typeof setTimeout> | undefined;

export type ExternalResourceTarget =
  | { kind: "url"; value: string }
  | { kind: "path"; value: string; line?: number };

export type ExternalResourceResolutionErrorCode =
  | "invalidLink"
  | "unsupportedProtocol"
  | "missingBaseDirectory"
  | "pathResolutionFailed";

export type ExternalResourceOpenErrorCode =
  | "invalidPath"
  | "pathNotFound"
  | "pathInaccessible"
  | "unsupportedPathType"
  | "pathOpenUnavailable"
  | "openFailed";

export class ExternalResourceResolutionError extends Error {
  constructor(public readonly code: ExternalResourceResolutionErrorCode) {
    super(code);
    this.name = "ExternalResourceResolutionError";
  }
}

export class ExternalResourceOpenError extends Error {
  constructor(public readonly code: ExternalResourceOpenErrorCode) {
    super(code);
    this.name = "ExternalResourceOpenError";
  }
}

function resolveRelativePath(baseDir: string, relativePath: string): string {
  const isWin = desktopPlatform() === "win32";
  const separator = isWin ? "\\" : "/";
  const normalizedBase = baseDir.endsWith(separator) ? baseDir : baseDir + separator;
  return normalizedBase + relativePath.replace(/^[\/\\]+/, "");
}

export function beginExternalResourceHandoff() {
  if (externalResourceHandoffTimer) clearTimeout(externalResourceHandoffTimer);
  document.body.classList.add(EXTERNAL_RESOURCE_HANDOFF_CLASS);
  externalResourceHandoffTimer = setTimeout(() => {
    externalResourceHandoffTimer = undefined;
    if (document.hasFocus()) finishExternalResourceHandoff();
  }, 2000);
}

export function finishExternalResourceHandoff() {
  if (externalResourceHandoffTimer) clearTimeout(externalResourceHandoffTimer);
  externalResourceHandoffTimer = undefined;
  document.body.classList.remove(EXTERNAL_RESOURCE_HANDOFF_CLASS);
}

function decodePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ExternalResourceResolutionError("invalidLink");
  }
}

/** 剥掉路径末尾的行列定位（#L12 / #L12C3-L20 / :12 / :12:3），保留起始行号供查看器跳转 */
function parseFileLocation(value: string): { value: string; line?: number } {
  let line: number | undefined;
  const takeLine = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    // 行号从 1 起，0 或非法值视为没有行号；两种后缀同时存在时取先剥到的 #L 形式
    if (line === undefined && Number.isFinite(parsed) && parsed > 0) line = parsed;
    return "";
  };
  const withoutHashLocation = value.replace(
    /#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i,
    (_, row: string) => takeLine(row),
  );
  const stripped = withoutHashLocation.replace(
    /:(\d+)(?::\d+)?$/,
    (_, row: string) => takeLine(row),
  );
  return { value: stripped, line };
}

function isWindowsAbsolutePath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
}

function fileUrlToPath(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ExternalResourceResolutionError("invalidLink");
  }

  let path = decodePath(url.pathname);
  if (url.hostname && url.hostname !== "localhost") path = `//${url.hostname}${path}`;
  if (/^\/[a-zA-Z]:\//.test(path)) path = path.slice(1);
  return path;
}

function hasUnsupportedProtocol(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value);
}

export async function resolveExternalResourceTarget(
  rawHref: string,
  baseDirectory?: string,
): Promise<ExternalResourceTarget> {
  const href = rawHref.trim();
  if (!href || href.includes("\0") || href.startsWith("#")) {
    throw new ExternalResourceResolutionError("invalidLink");
  }

  if (/^https?:\/\//i.test(href) || href.startsWith("//")) {
    try {
      const url = new URL(href.startsWith("//") ? `https:${href}` : href);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new ExternalResourceResolutionError("unsupportedProtocol");
      }
      return { kind: "url", value: url.toString() };
    } catch (error) {
      if (error instanceof ExternalResourceResolutionError) throw error;
      throw new ExternalResourceResolutionError("invalidLink");
    }
  }

  // 行号一律在解码前剥离：%23L12 / %3A12 解码后是文件名的一部分，不能再当行号。
  if (/^file:/i.test(href)) {
    // URL.pathname 不包含 hash，#L12 形式的行号必须在转路径前剥离
    const { value, line } = parseFileLocation(href);
    return toPathTarget(fileUrlToPath(value), line);
  }

  const location = parseFileLocation(href);
  if (isWindowsAbsolutePath(href) || href.startsWith("/")) {
    return toPathTarget(decodePath(location.value), location.line);
  }
  if (hasUnsupportedProtocol(href)) {
    throw new ExternalResourceResolutionError("unsupportedProtocol");
  }

  const relativePath = decodePath(location.value);
  const isHomePath =
    relativePath === "~" || relativePath.startsWith("~/") || relativePath.startsWith("~\\");
  if (!isHomePath && !baseDirectory) {
    throw new ExternalResourceResolutionError("missingBaseDirectory");
  }
  if (!hasDesktopBridge()) throw new ExternalResourceResolutionError("pathResolutionFailed");
  try {
    if (!isHomePath) {
      return toPathTarget(resolveRelativePath(baseDirectory!, relativePath), location.line);
    }
    const home = await call(appIpc.getHomeDirectory);
    const path = relativePath === "~" ? home : resolveRelativePath(home, relativePath.slice(2));
    return toPathTarget(path, location.line);
  } catch (error) {
    if (error instanceof ExternalResourceResolutionError) throw error;
    throw new ExternalResourceResolutionError("pathResolutionFailed");
  }
}

function toPathTarget(path: string, line: number | undefined): ExternalResourceTarget {
  if (!path) throw new ExternalResourceResolutionError("invalidLink");
  return { kind: "path", value: path, line };
}

export async function openExternalResource(target: ExternalResourceTarget): Promise<void> {
  if (target.kind === "url") {
    if (hasDesktopBridge()) {
      try {
        await call(shellIpc.openExternal, { url: target.value });
        return;
      } catch {
        throw new ExternalResourceOpenError("openFailed");
      }
    }

    const opened = window.open(target.value, "_blank", "noopener,noreferrer");
    if (!opened) throw new ExternalResourceOpenError("openFailed");
    return;
  }

  if (!hasDesktopBridge()) {
    throw new ExternalResourceOpenError("pathOpenUnavailable");
  }

  beginExternalResourceHandoff();
  let error: string | undefined;
  try {
    // Electron shell.openPath 以返回非空描述表示失败，而不是抛错。
    error = await call(shellIpc.openPath, { path: target.value });
  } catch {
    error = "openFailed";
  }
  if (error) {
    finishExternalResourceHandoff();
    throw new ExternalResourceOpenError("openFailed");
  }
}

/** 在系统文件管理器中定位文件或目录；路径为空时主进程返回 false 且不弹窗。失败按 call 抛错，降级由调用方决定。 */
export function revealInFolder(path: string): Promise<boolean> {
  return call(shellIpc.showItemInFolder, { path });
}

/** 交给系统默认浏览器打开，失败直接抛错，不降级。 */
export function openInSystemBrowser(url: string): Promise<void> {
  return call(shellIpc.openExternal, { url });
}

/** 打开 macOS「隐私与安全性 → 完全磁盘访问」。地址不是 http(s)，公开的 openExternal 不放行，所以单列；失败按 call 抛错。 */
export function openFullDiskAccessSettings(): Promise<void> {
  return call(shellIpc.openExternal, { url: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles" });
}
