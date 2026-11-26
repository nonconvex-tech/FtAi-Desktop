import { app } from "electron";
import {
  existsSync,
  statSync,
  realpathSync,
  mkdirSync,
  copyFileSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, basename, extname, isAbsolute } from "node:path";
import { attachmentsIpc, type AttachmentDownloadResult, type AttachmentPathInfo } from "@shared/ipc/attachments";
import { IpcError } from "@shared/ipc/result";
import { getFtaiHome } from "../desktop-data";
import { handle } from "./handle";

/**
 * 支持预览与下载的图片扩展名列表
 */
export const PREVIEWABLE_IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
]);


/**
 * 判断指定文件路径是否为受支持的预览图片格式
 */
export function isPreviewableImage(filePath: string): boolean {
  const ext = extname(filePath).replace(/^\./, "").toLowerCase();
  return PREVIEWABLE_IMAGE_EXTENSIONS.has(ext);
}

/**
 * 检查文件路径状态、字节大小、规范化真实路径及类型
 * 对照 Rust 原版 ftai_attachment_paths_inspect 实现
 */
export function inspectAttachmentPaths(paths: string[]): AttachmentPathInfo[] {
  return paths.map((originalPath) => {
    const rawName = basename(originalPath);
    const name = rawName && rawName.trim() ? rawName : originalPath;

    // 附件路径必须是绝对路径；相对路径交给 realpathSync 会按主进程 cwd 解析，
    // 可能误命中同名文件，因此统一拒绝并标记为不可用。
    if (!isAbsolute(originalPath)) {
      return { path: originalPath, name, kind: "unavailable" };
    }

    try {
      const canonicalPath = realpathSync(originalPath);
      const stat = statSync(canonicalPath);

      if (stat.isFile()) {
        return {
          path: originalPath,
          canonicalPath,
          name,
          size: stat.size,
          kind: "file",
        };
      }

      if (stat.isDirectory()) {
        return {
          path: originalPath,
          canonicalPath,
          name,
          kind: "directory",
        };
      }

      return {
        path: originalPath,
        canonicalPath,
        name,
        kind: "unavailable",
      };
    } catch {
      return {
        path: originalPath,
        name,
        kind: "unavailable",
      };
    }
  });
}

/**
 * 寻找目标下载目录下未被占用的安全文件名（递增避让算法）
 * 对照 Rust 原版 available_download_path 实现
 */
export function getAvailableDownloadPath(
  downloadsDir: string,
  fileName: string,
): string {
  const requested = join(downloadsDir, fileName);
  if (!existsSync(requested)) {
    return requested;
  }

  const ext = extname(fileName);
  const stem = basename(fileName, ext) || "image";

  for (let index = 1; ; index++) {
    const candidateName = ext ? `${stem} (${index})${ext}` : `${stem} (${index})`;
    const candidate = join(downloadsDir, candidateName);
    if (!existsSync(candidate)) {
      return candidate;
    }
  }
}

/**
 * 下载附件图片并保存至用户系统下载目录
 * 对照 Rust 原版 ftai_attachment_image_download 实现
 */
export function downloadAttachmentImage(
  downloadsDir: string,
  sourcePath: string,
): AttachmentDownloadResult {
  let canonicalSource: string;
  try {
    canonicalSource = realpathSync(sourcePath);
  } catch {
    throw new IpcError("attachment_download_source_unavailable");
  }

  if (!isPreviewableImage(canonicalSource)) {
    throw new IpcError("attachment_download_source_unsupported");
  }

  try {
    const stat = statSync(canonicalSource);
    if (!stat.isFile()) {
      throw new IpcError("attachment_download_source_unsupported");
    }
  } catch (err) {
    if (
      err instanceof IpcError &&
      err.code === "attachment_download_source_unsupported"
    ) {
      throw err;
    }
    throw new IpcError("attachment_download_source_unavailable");
  }

  const fileName = basename(canonicalSource);
  if (!fileName) {
    throw new IpcError("attachment_download_name_unavailable");
  }

  try {
    mkdirSync(downloadsDir, { recursive: true });
  } catch {
    throw new IpcError("attachment_download_directory_unavailable");
  }

  const destination = getAvailableDownloadPath(downloadsDir, fileName);
  try {
    copyFileSync(canonicalSource, destination);
  } catch {
    throw new IpcError("attachment_download_copy_failed");
  }

  return {
    fileName: basename(destination),
  };
}

/** data URL 图片单次落盘上限 (32MB)：整张图要先在内存里解码，不设上限等于让渲染进程决定主进程吃多少内存。 */
export const MAX_IMAGE_DATA_URL_BYTES = 32 * 1024 * 1024;

/** data URL 允许的图片类型，与可预览扩展名一一对应。 */
const IMAGE_DATA_URL_EXTENSIONS = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
  ["image/bmp", "bmp"],
]);

/**
 * 文件名由主进程重新拼：渲染进程给的只是建议名，直接落盘等于把命名权交出去。
 * 只留字母数字、连字符和下划线，其余一律折成连字符，首尾连字符去掉。
 */
function safeDownloadBaseName(suggested: string): string {
  const cleaned = suggested
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "image";
}

/**
 * 把内联 data URL 图片保存到下载目录。
 *
 * Agent 截图只存在于会话记录里，没有磁盘路径，走不了按路径复制的
 * downloadAttachmentImage，所以单开这条通道。
 */
export function downloadImageDataUrl(
  downloadsDir: string,
  dataUrl: string,
  suggestedName: string,
): AttachmentDownloadResult {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl);
  const extension = match ? IMAGE_DATA_URL_EXTENSIONS.get(match[1].toLowerCase()) : undefined;
  if (!match || !extension) {
    throw new IpcError("image_download_source_unsupported");
  }

  const base64 = match[2];
  // base64 每 4 个字符还原 3 字节，先按长度估算，避免先解码再发现超限。
  if (Math.ceil(base64.length / 4) * 3 > MAX_IMAGE_DATA_URL_BYTES) {
    throw new IpcError("image_download_source_too_large");
  }

  const bytes = Buffer.from(base64, "base64");
  if (!bytes.length) {
    throw new IpcError("image_download_source_unsupported");
  }
  if (bytes.length > MAX_IMAGE_DATA_URL_BYTES) {
    throw new IpcError("image_download_source_too_large");
  }

  try {
    mkdirSync(downloadsDir, { recursive: true });
  } catch {
    throw new IpcError("attachment_download_directory_unavailable");
  }

  const destination = getAvailableDownloadPath(
    downloadsDir,
    `${safeDownloadBaseName(suggestedName)}.${extension}`,
  );
  try {
    writeFileSync(destination, bytes);
  } catch {
    throw new IpcError("attachment_download_copy_failed");
  }

  return { fileName: basename(destination) };
}

/** 严格的 base64 字符集：Buffer.from 遇到非法字符会静默跳过，截断的图会被当成好图落盘。 */
const STRICT_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * 把对话里拖进输入框的 data: 图片（浏览器截图）存成系统临时目录下的文件，返回绝对路径。
 *
 * 截图没有磁盘路径，而附件管道只认本地文件，做法同粘贴截图（落系统临时目录、不主动清理）。
 * 文件名按图片内容的哈希取：同一张图拖两次得到同一路径，现有「按规范路径去重」就能识别出重复。
 * 每次都重新写入，不沿用已存在的同名文件，避免拿到被改坏或写了一半的旧文件。
 */
export function saveImageDataUrlToTempFile(tempDir: string, dataUrl: string): string {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(typeof dataUrl === "string" ? dataUrl : "");
  const extension = match ? IMAGE_DATA_URL_EXTENSIONS.get(match[1].toLowerCase()) : undefined;
  if (!match || !extension) {
    throw new IpcError("image_temp_source_unsupported");
  }

  const base64 = match[2];
  // 与下载截图同一上限；先按长度估算，避免先解码再发现超限。
  if (Math.ceil(base64.length / 4) * 3 > MAX_IMAGE_DATA_URL_BYTES) {
    throw new IpcError("image_temp_source_too_large");
  }
  if (!STRICT_BASE64.test(base64)) {
    throw new IpcError("image_temp_source_unsupported");
  }

  const bytes = Buffer.from(base64, "base64");
  if (!bytes.length) {
    throw new IpcError("image_temp_source_unsupported");
  }
  if (bytes.length > MAX_IMAGE_DATA_URL_BYTES) {
    throw new IpcError("image_temp_source_too_large");
  }

  // 取 sha256 前 16 位十六进制：文件名可读，碰撞概率在 2^64 量级，足够区分不同截图。
  const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const destination = join(tempDir, `ftai-image-${digest}.${extension}`);
  try {
    writeFileSync(destination, bytes);
  } catch {
    throw new IpcError("image_temp_write_failed");
  }
  return destination;
}

/** 系统下载目录取不到时（如沙箱环境）退回应用数据目录下的 downloads。 */
function resolveDownloadsDir(): string {
  try {
    return app.getPath("downloads");
  } catch {
    return join(getFtaiHome(), "downloads");
  }
}

/**
 * 注册聊天附件的路径探测、隔离暂存与另存到下载目录 IPC 路由
 */
export function registerAttachmentsIpc(): void {
  // STUB-01: 探测文件状态、大小与类型
  handle(attachmentsIpc.pathsInspect, (payload) => inspectAttachmentPaths(payload?.paths ?? []));

  // STUB-02: 安全复制与隔离暂存

  // STUB-03: 下载附件图片至系统下载目录
  handle(attachmentsIpc.imageDownload, (payload) => downloadAttachmentImage(resolveDownloadsDir(), payload?.path ?? ""));

  // Agent 截图等内联图片：没有磁盘路径，按 data URL 落盘
  handle(attachmentsIpc.imageDataUrlDownload, (payload) =>
    downloadImageDataUrl(resolveDownloadsDir(), payload?.dataUrl ?? "", payload?.fileName ?? ""));

  // 对话里的截图拖进输入框：data: 图片落成临时文件，再走附件管道
  handle(attachmentsIpc.imageDataUrlSaveTemp, (payload) =>
    ({ path: saveImageDataUrlToTempFile(tmpdir(), payload?.dataUrl ?? "") }));
}
