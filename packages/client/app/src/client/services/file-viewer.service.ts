import type { CheckedTextRead, WriteTextCheckedResult } from "@/types/host/files";
import { bytesToBase64 } from "@/lib/base64";
import { ftaiFiles } from "./rust/files.rust";
import { IMAGE_MIME_BY_EXTENSION } from "@/lib/local-file-reference";
import {
  decodeCsvBytes,
  isCsvPreviewPath,
  type CsvTextEncoding,
} from "@/lib/csv";
import {
  isUnsupportedBinaryMediaPath,
  playableAudioMimeType,
  playableVideoMimeType,
  streamableImageMimeType,
} from "@shared/local-media";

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
  /** 非图片按严格 UTF-8 解码；CSV/TSV 额外回退 GB18030 等编码；解不出来（二进制）为 null。 */
  text: string | null;
  /** CSV/TSV 的解码编码；缺省按 UTF-8，非 UTF-8 时界面只读展示避免保存转码。 */
  textEncoding?: CsvTextEncoding;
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
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  ...IMAGE_MIME_BY_EXTENSION,
};

/** 与 path.extname 一致：以点开头的文件名（如 .env）没有扩展名。 */
function fileViewMimeType(path: string): string | null {
  const playable = playableVideoMimeType(path) ?? playableAudioMimeType(path);
  if (playable) return playable;
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  return FILE_VIEW_MIME_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? streamableImageMimeType(path);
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

/** 严格解码：同时拒绝非法 UTF-8 字节与前 8KB 内的 NUL 字节，避免二进制文件头被伪装成源码正文。 */
function decodeUtf8Strict(bytes: Uint8Array): string | null {
  const probeLimit = Math.min(bytes.length, 8192);
  for (let i = 0; i < probeLimit; i += 1) {
    if (bytes[i] === 0) return null;
  }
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
      // 音视频由主进程自定义协议按 HTTP Range 流式播放，不经宿主整文件 base64 读入内存，也不受 10MB 文本上限限制。
      if (mimeType?.startsWith("video/") || mimeType?.startsWith("audio/")) {
        return {
          exists: true,
          isDirectory: false,
          isFile: true,
          text: null,
          base64: null,
          mimeType,
          tooLarge: false,
          sizeBytes: metadata.size,
        };
      }
      // 明确不支持预览的二进制媒体/压缩包（如 .mov/.mkv/.zip）直接只取元信息，不读字节也不误判为文本。
      if (isUnsupportedBinaryMediaPath(filePath)) {
        return {
          exists: true,
          isDirectory: false,
          isFile: true,
          text: null,
          base64: null,
          mimeType: null,
          tooLarge: false,
          sizeBytes: metadata.size,
        };
      }
      if (metadata.size > MAX_FILE_VIEW_BYTES) {
        // 大图片（>10MB）同样交由本地媒体流式协议按需读取，避免误报超出预览上限。
        if (mimeType?.startsWith("image/") && streamableImageMimeType(filePath)) {
          return {
            exists: true,
            isDirectory: false,
            isFile: true,
            text: null,
            base64: null,
            mimeType,
            tooLarge: false,
            sizeBytes: metadata.size,
          };
        }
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
      let text: string | null = null;
      let textEncoding: CsvTextEncoding | undefined;
      if (!isImage) {
        if (isCsvPreviewPath(filePath)) {
          // Excel 导出的中文 CSV 常是 GB18030/UTF-16；CSV 专用解码回退，不改变其它文件的严格 UTF-8 判定。
          const decoded = decodeCsvBytes(bytes);
          text = decoded?.text ?? null;
          textEncoding = decoded?.encoding;
        } else {
          text = decodeUtf8Strict(bytes);
        }
      }
      return {
        exists: true,
        isDirectory: false,
        isFile: true,
        // 非图片按文本解码；解不出来就是二进制，前端据此走「不支持预览」
        text,
        textEncoding,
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
  /** 读取带 SHA-256 哈希与受保护标记的文本快照，供轻量编辑器启用在线编辑与冲突锁。 */
  readChecked(path: string): Promise<CheckedTextRead> {
    return ftaiFiles.readTextChecked(path);
  },
  /** 带 `expectedHash` 冲突检测的文本写入（无 expectedHash 时表示用户显式确认覆盖/重建）。 */
  writeChecked(
    path: string,
    text: string,
    expectedHash?: string | null,
  ): Promise<WriteTextCheckedResult> {
    return ftaiFiles.writeTextChecked(path, text, expectedHash);
  },
};
