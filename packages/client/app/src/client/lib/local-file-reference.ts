/**
 * 聊天里的本机文件引用解析（Markdown 图片与 `ftai_app.send_file` 共用）。
 *
 * 这一层刻意不碰文件系统：只判断字符串属于本机路径、网络地址还是无法解析。
 * 相对路径必须带基准目录，否则会拼出看似绝对的伪路径；网络共享地址（`\\\\host\\share`）
 * 与带主机名的 `file://host/...` 一律不认，因为读取它们可能触发 SMB 登录并泄露凭据哈希。
 */

import { isWindows } from "@/lib/platform";

export type FileReferenceResolution =
  | { kind: "local"; path: string }
  | { kind: "remote"; url: string }
  | { kind: "unsupported" };

/** 路径规则按目标平台解释；不传时实现按 `@/lib/platform` 的当前平台判断。 */
export type FileReferencePlatform = "windows" | "posix";

/** 图片扩展名与文件预览共用同一份清单：`send_file` 判断类型、Markdown 决定能否内联。 */
export const IMAGE_MIME_BY_EXTENSION = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
} as const;

const IMAGE_FILE_EXTENSIONS = new Set(Object.keys(IMAGE_MIME_BY_EXTENSION));

function extensionOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  // 与 path.extname 一致：以点开头的文件名（如 .env）没有扩展名。
  if (dot <= 0) return "";
  return name.slice(dot + 1).toLowerCase();
}

function decodeFileUrlPath(body: string): string | null {
  try {
    return decodeURIComponent(body);
  } catch {
    return null;
  }
}

/** 规范化相对路径拼接；只处理 `.`、`..` 与重复分隔符，不改变绝对路径的原始写法。 */
function joinPath(base: string, relative: string, windows: boolean): string {
  const separator = windows && (base.includes("\\") || !base.includes("/")) ? "\\" : "/";
  const combined = `${base.replace(/[\\/]+$/, "")}${separator}${relative}`;
  const drive = windows && /^[a-zA-Z]:/.test(combined) ? combined.slice(0, 2) : "";
  const rest = drive ? combined.slice(2) : combined;
  const absolute = rest.startsWith("/") || rest.startsWith("\\");
  const parts: string[] = [];
  for (const part of rest.split(/[\\/]+/)) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length) parts.pop();
      else if (!absolute) parts.push(part);
      continue;
    }
    parts.push(part);
  }
  const normalized = parts.join(separator);
  if (drive) return `${drive}${separator}${normalized}`;
  return `${absolute ? separator : ""}${normalized}`;
}

export function resolveFileReference(
  source: string,
  cwd?: string | null,
  platform: FileReferencePlatform = isWindows ? "windows" : "posix",
): FileReferenceResolution {
  const raw = source.trim();
  if (!raw || /^data:/i.test(raw)) return { kind: "unsupported" };

  const http = raw.match(/^(https?):\/\//i);
  if (http) {
    return { kind: "remote", url: `${http[1].toLowerCase()}://${raw.slice(http[0].length)}` };
  }
  // 协议相对地址按网络图片处理；不能当成 POSIX 的“双斜杠本机路径”。
  if (raw.startsWith("//")) return { kind: "remote", url: `https:${raw}` };
  // Windows 网络共享路径在任何平台都不认：读取它可能触发 SMB 登录并泄露凭据哈希。
  if (raw.startsWith("\\\\")) return { kind: "unsupported" };

  if (/^file:/i.test(raw)) {
    const body = raw.slice(5);
    // 只有 file:///... 这种没有主机名的写法才是本机路径。
    if (!body.startsWith("//")) return { kind: "unsupported" };
    const rest = body.slice(2);
    if (!rest || !rest.startsWith("/")) return { kind: "unsupported" };
    const decoded = decodeFileUrlPath(rest);
    if (decoded === null) return { kind: "unsupported" };
    if (platform === "windows") {
      if (!/^\/[a-zA-Z]:[\\/]/.test(decoded)) return { kind: "unsupported" };
      return { kind: "local", path: decoded.slice(1) };
    }
    // POSIX 下 file:///C:/... 是挂载在外面的盘符写法，不能当成当前系统的本机路径。
    if (/^\/[a-zA-Z]:[\\/]/.test(decoded)) return { kind: "unsupported" };
    return { kind: "local", path: decoded };
  }

  if (platform === "windows") {
    if (/^[a-zA-Z]:[\\/]/.test(raw)) return { kind: "local", path: raw };
    // Windows 规则下 POSIX 绝对路径与其它协议都不认。
    if (raw.startsWith("/") || /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(raw)) {
      return { kind: "unsupported" };
    }
  } else {
    if (raw.startsWith("/")) return { kind: "local", path: raw };
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(raw)) return { kind: "unsupported" };
  }

  const base = cwd?.trim();
  if (!base) return { kind: "unsupported" };
  return { kind: "local", path: joinPath(base, raw, platform === "windows") };
}

/** 按扩展名判断是否图片；`send_file` 的 kind 与卡片/内嵌选择共用这一口径。 */
export function isImageFilePath(path: string): boolean {
  return IMAGE_FILE_EXTENSIONS.has(extensionOf(path));
}
