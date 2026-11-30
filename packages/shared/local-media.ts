/**
 * 本地媒体流式预览的共享契约与纯判断逻辑（Electron 主进程与渲染进程共用，不依赖 Node/Electron/React）。
 *
 * 与 Codex 的 `app://fs/@fs` 策略对齐：
 * 1. 只放行浏览器可安全渲染/播放的 `video/*`、`audio/*`、`image/*` MIME 白名单，避免通过本地协议读取任意文本/凭据文件；
 * 2. 将 Chromium 原生可靠解码的视频（mp4/webm/ogv）与不支持的封装（mov/mkv/avi 等）分开，便于前端给出明确格式提示。
 */

export const LOCAL_FILE_PROTOCOL_SCHEME = "ftai";
export const LOCAL_FILE_PROTOCOL_HOST = "local-file";

/** Chromium 原生可稳定播放的视频封装格式。 */
export const PLAYABLE_VIDEO_MIME_BY_EXTENSION = {
  mp4: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
} as const;

/** 常见但 Chromium 无法稳定内联播放的视频封装，用于输出细化的不支持提示与产物归类（排除 `.ts` 避免与 TypeScript 源码冲突）。 */
export const UNSUPPORTED_VIDEO_EXTENSIONS = [
  "mov",
  "avi",
  "mkv",
  "m4v",
  "wmv",
  "flv",
  "m2ts",
  "3gp",
] as const;

/** Chromium 原生可稳定播放的音频格式。 */
export const PLAYABLE_AUDIO_MIME_BY_EXTENSION = {
  aac: "audio/aac",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  mp4a: "audio/mp4",
  oga: "audio/ogg",
  ogg: "audio/ogg",
  opus: "audio/opus",
  wav: "audio/wav",
} as const;

export const UNSUPPORTED_AUDIO_EXTENSIONS = [
  "wma",
  "aiff",
  "aif",
  "mid",
  "midi",
  "amr",
] as const;

/** 可经本地流式协议安全读取的图片格式。 */
export const STREAMABLE_IMAGE_MIME_BY_EXTENSION = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  webp: "image/webp",
} as const;

export const UNSUPPORTED_IMAGE_EXTENSIONS = [
  "tif",
  "tiff",
  "psd",
  "heic",
  "heif",
  "raw",
  "cr2",
  "nef",
  "dng",
] as const;

export const ARCHIVE_EXTENSIONS = [
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "dmg",
  "iso",
  "pkg",
] as const;

const DOCUMENT_NATIVE_OPEN_EXTENSIONS = new Set([
  "doc",
  "docx",
  "xls",
  "xlsx",
  "xlsm",
  "ppt",
  "pptx",
  "pdf",
  "key",
  "pages",
  "numbers",
  "odt",
  "ods",
  "odp",
  "rtf",
]);

const PLAYABLE_VIDEO_MIME: Readonly<Record<string, string>> = PLAYABLE_VIDEO_MIME_BY_EXTENSION;
const PLAYABLE_AUDIO_MIME: Readonly<Record<string, string>> = PLAYABLE_AUDIO_MIME_BY_EXTENSION;
const STREAMABLE_IMAGE_MIME: Readonly<Record<string, string>> = STREAMABLE_IMAGE_MIME_BY_EXTENSION;

const ALL_VIDEO_EXTENSIONS = new Set<string>([
  ...Object.keys(PLAYABLE_VIDEO_MIME_BY_EXTENSION),
  ...UNSUPPORTED_VIDEO_EXTENSIONS,
]);

const ALL_AUDIO_EXTENSIONS = new Set<string>([
  ...Object.keys(PLAYABLE_AUDIO_MIME_BY_EXTENSION),
  ...UNSUPPORTED_AUDIO_EXTENSIONS,
]);

const ALL_IMAGE_EXTENSIONS = new Set<string>([
  ...Object.keys(STREAMABLE_IMAGE_MIME_BY_EXTENSION),
  ...UNSUPPORTED_IMAGE_EXTENSIONS,
]);

const UNSUPPORTED_IMAGE_SET = new Set<string>(UNSUPPORTED_IMAGE_EXTENSIONS);
const ARCHIVE_EXTENSION_SET = new Set<string>(ARCHIVE_EXTENSIONS);
const KNOWN_UNSUPPORTED_BINARY_EXTENSIONS = new Set<string>([
  ...UNSUPPORTED_VIDEO_EXTENSIONS,
  ...UNSUPPORTED_AUDIO_EXTENSIONS,
  ...UNSUPPORTED_IMAGE_EXTENSIONS,
  ...ARCHIVE_EXTENSIONS,
]);

/** 与 path.extname 一致：以点开头的文件名（如 .env）没有扩展名。 */
export function localMediaExtension(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, "/");
  const name = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot + 1).toLowerCase();
}

export function playableVideoMimeType(filePath: string): string | null {
  return PLAYABLE_VIDEO_MIME[localMediaExtension(filePath)] ?? null;
}

export function playableAudioMimeType(filePath: string): string | null {
  return PLAYABLE_AUDIO_MIME[localMediaExtension(filePath)] ?? null;
}

export function streamableImageMimeType(filePath: string): string | null {
  return STREAMABLE_IMAGE_MIME[localMediaExtension(filePath)] ?? null;
}

/** 仅允许通过 ftai://local-file 流式传输的媒体 MIME 白名单。 */
export function localMediaMimeType(filePath: string): string | null {
  return (
    playableVideoMimeType(filePath)
    ?? playableAudioMimeType(filePath)
    ?? streamableImageMimeType(filePath)
  );
}

export function isVideoFilePath(filePath: string): boolean {
  return ALL_VIDEO_EXTENSIONS.has(localMediaExtension(filePath));
}

export function isAudioFilePath(filePath: string): boolean {
  return ALL_AUDIO_EXTENSIONS.has(localMediaExtension(filePath));
}

export function isAnyImageFilePath(filePath: string): boolean {
  return ALL_IMAGE_EXTENSIONS.has(localMediaExtension(filePath));
}

/** 明确属于不可内联预览的二进制封装（如 .mov/.mkv/.zip/.psd 等），读取时跳过 UTF-8 文本解码。 */
export function isUnsupportedBinaryMediaPath(filePath: string): boolean {
  return KNOWN_UNSUPPORTED_BINARY_EXTENSIONS.has(localMediaExtension(filePath));
}

/** 媒体、文档与压缩包应优先用原生系统应用打开，而不是混入代码编辑器列表。 */
export function prefersNativeOpenTarget(filePath: string): boolean {
  const ext = localMediaExtension(filePath);
  if (!ext) return false;
  return (
    ALL_VIDEO_EXTENSIONS.has(ext)
    || ALL_AUDIO_EXTENSIONS.has(ext)
    || ALL_IMAGE_EXTENSIONS.has(ext)
    || ARCHIVE_EXTENSION_SET.has(ext)
    || DOCUMENT_NATIVE_OPEN_EXTENSIONS.has(ext)
  );
}

export type UnsupportedPreviewKind = "video" | "audio" | "image" | "archive" | "binary";

/** 为不可预览文件给出细分类型，便于空态展示比泛泛「二进制文件」更明确的指引。 */
export function classifyUnsupportedPreviewKind(filePath: string): UnsupportedPreviewKind {
  const ext = localMediaExtension(filePath);
  if (ALL_VIDEO_EXTENSIONS.has(ext)) return "video";
  if (ALL_AUDIO_EXTENSIONS.has(ext)) return "audio";
  if (UNSUPPORTED_IMAGE_SET.has(ext) || ALL_IMAGE_EXTENSIONS.has(ext)) return "image";
  if (ARCHIVE_EXTENSION_SET.has(ext)) return "archive";
  return "binary";
}

/**
 * 构造本地媒体流式地址；带可选版本号 query 以便文件原地覆写后刷新播放器（规避 Chromium 媒体缓存）。
 */
export function buildLocalMediaUrl(filePath: string, version?: number): string {
  const encoded = encodeURIComponent(filePath.trim());
  const base = `${LOCAL_FILE_PROTOCOL_SCHEME}://${LOCAL_FILE_PROTOCOL_HOST}/${encoded}`;
  return version && version > 0 ? `${base}?v=${version}` : base;
}

export interface ByteRange {
  start: number;
  end: number;
}

/**
 * 解析标准单段 HTTP `Range: bytes=...` 请求头。
 * 支持 `bytes=start-end`、`bytes=start-`、`bytes=-suffix`；多段或非法/越界范围返回 null（由调用方回 416）。
 */
export function parseByteRangeHeader(header: string, totalSize: number): ByteRange | null {
  if (!Number.isInteger(totalSize) || totalSize <= 0) return null;
  const trimmed = header.trim();
  if (!/^bytes=/i.test(trimmed)) return null;
  const spec = trimmed.slice(6).trim();
  // 不支持多段 multipart range；视频拖动只需单段范围。
  if (!spec || spec.includes(",")) return null;
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;

  if (!rawStart) {
    // 后缀范围 bytes=-N：取文件末尾 N 字节
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return null;
    const start = Math.max(0, totalSize - suffixLength);
    return { start, end: totalSize - 1 };
  }

  const start = Number.parseInt(rawStart, 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) return null;

  if (!rawEnd) {
    return { start, end: totalSize - 1 };
  }

  const requestedEnd = Number.parseInt(rawEnd, 10);
  if (!Number.isFinite(requestedEnd) || requestedEnd < start) return null;
  const end = Math.min(requestedEnd, totalSize - 1);
  return { start, end };
}
