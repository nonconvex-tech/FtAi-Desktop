import { bytesToBase64 } from "@/lib/base64";
import { ftaiFiles } from "./rust/files.rust";
import { IMAGE_MIME_BY_EXTENSION } from "@/lib/local-file-reference";

/**
 * 文件查看面板读取结果。调用方（文件查看面板、会话网站产物卡、工具调用的图片预览）都以
 * exists / isDirectory / tooLarge 判断能否渲染，字段缺一不可。
 */
export interface FileViewSnapshot {
  /** 文件不存在（或读不到）不是错误：调用方要靠它区分「读失败」和「已被删除」。 */
  exists: boolean;
  isDirectory: boolean;
  /** 只有普通文件才能读取内容；目录、管道、设备等一律为 false。 */
  isFile: boolean;
  /** 非图片按严格 UTF-8 解码；解不出来（二进制）为 null，前端据此走「不支持预览」。 */
  text: string | null;
  /** 仅图片返回 base64。 */
  base64: string | null;
  mimeType: string | null;
  /** 超过单次读取上限时只回元信息，前端引导用外部应用打开。 */
  tooLarge: boolean;
  sizeBytes: number;
}

/** 只探测存在性与大小；二进制产物（Office/PDF）不该为了判断「还在不在」整份读进内存。 */
export interface FileStat {
  exists: boolean;
  isDirectory: boolean;
  /** 目录、管道、设备等存在但不是普通文件时保持 false。 */
  isFile: boolean;
  sizeBytes: number;
}

/** 文件查看面板的单次读取上限；超过则只返回元信息，前端引导用外部应用打开。 */
export const MAX_FILE_VIEW_BYTES = 10 * 1024 * 1024;

/**
 * 只按扩展名给出 MIME。图片决定走 base64 预览还是文本渲染，Markdown 决定是否提供预览模式；
 * 其余类型交给前端按 text 是否解得出来判断，不必在这里穷举。
 */
const FILE_VIEW_MIME_BY_EXTENSION: Record<string, string> = {
  md: "text/markdown",
  mdx: "text/markdown",
  markdown: "text/markdown",
  ...IMAGE_MIME_BY_EXTENSION,
};

/** 与 path.extname 一致：以点开头的文件名（如 .env）没有扩展名。 */
function fileViewMimeType(path: string): string | null {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  return FILE_VIEW_MIME_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? null;
}

function emptyFileViewSnapshot(mimeType: string | null): FileViewSnapshot {
  return {
    exists: false,
    isDirectory: false,
    isFile: false,
    text: null,
    base64: null,
    mimeType,
    tooLarge: false,
    sizeBytes: 0,
  };
}

/** 严格解码：宽松解码会把非法字节替换成 U+FFFD，那样二进制文件会被当成文本。 */
function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * 侧栏文件查看：读取任意绝对路径，内容分发交给前端按 mimeType 处理。经宿主的 files 插件。
 * 文件已删除、无权限等都按「不存在」展示，属于正常分支，不抛错。
 */
export const fileViewerService = {
  /** 不抛错：路径不存在或读取失败都返回 exists=false 的快照。 */
  async read(path: string): Promise<FileViewSnapshot> {
    const filePath = path.trim();
    const mimeType = fileViewMimeType(filePath);
    if (!filePath) return emptyFileViewSnapshot(mimeType);
    try {
      // 先取元数据：目录与超限文件只回元信息，不读内容。
      const metadata = await ftaiFiles.stat(filePath);
      if (metadata.isDirectory) {
        return { ...emptyFileViewSnapshot(mimeType), exists: true, isDirectory: true };
      }
      // 管道、设备等非普通文件不能按文件读取：直接读可能阻塞。
      if (!metadata.isFile) {
        return { ...emptyFileViewSnapshot(mimeType), exists: true, sizeBytes: metadata.size };
      }
      if (metadata.size > MAX_FILE_VIEW_BYTES) {
        return {
          ...emptyFileViewSnapshot(mimeType),
          exists: true,
          isFile: true,
          tooLarge: true,
          sizeBytes: metadata.size,
        };
      }
      const { data: bytes } = await ftaiFiles.read(filePath);
      const isImage = Boolean(mimeType?.startsWith("image/"));
      return {
        exists: true,
        isDirectory: false,
        isFile: true,
        // 非图片一律尝试严格 UTF-8 解码：解不出来就是二进制，前端据此走「不支持预览」
        text: isImage ? null : decodeUtf8Strict(bytes),
        base64: isImage ? bytesToBase64(bytes) : null,
        mimeType,
        tooLarge: false,
        sizeBytes: metadata.size,
      };
    } catch {
      return emptyFileViewSnapshot(mimeType);
    }
  },
  /** 调用方判定「产物还在不在」靠的是 exists，Office/PDF 产物卡只走这条；不抛错。 */
  async stat(path: string): Promise<FileStat> {
    if (!path) return { exists: false, isDirectory: false, isFile: false, sizeBytes: 0 };
    try {
      const metadata = await ftaiFiles.stat(path);
      return {
        exists: true,
        isDirectory: metadata.isDirectory,
        isFile: metadata.isFile,
        sizeBytes: metadata.size,
      };
    } catch {
      return { exists: false, isDirectory: false, isFile: false, sizeBytes: 0 };
    }
  },
};
