/**
 * 右栏文档预览的格式判断与失败分类。读文件与渲染在 services/document-preview.service.ts。
 */

/** 已知的文档格式。只有 PDF 与 pptx 能渲染，其余显示「不支持预览」并提供用系统应用打开（同旧版）。 */
export type DocumentPreviewKind = "pdf" | "word" | "excel" | "powerpoint";

/** 预览失败的种类，对应 `sidePanel.preview.errors.*` 文案。 */
export type DocumentPreviewErrorCode =
  | "notFound"
  | "isDirectory"
  | "tooLarge"
  | "unsupportedFormat"
  | "parseFailed"
  | "renderFailed"
  | "readFailed";

/** 预览读取的单文件上限，同旧版；pptx 由宿主插件按同一上限检查。 */
export const MAX_DOCUMENT_PREVIEW_BYTES = 256 * 1024 * 1024;

const KIND_BY_EXTENSION: Readonly<Record<string, DocumentPreviewKind>> = {
  pdf: "pdf",
  doc: "word",
  docx: "word",
  xls: "excel",
  xlsx: "excel",
  ppt: "powerpoint",
  pptx: "powerpoint",
};

function extensionOf(path: string): string {
  const name = path.trim().replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** 按扩展名判断文档格式（大小写不敏感）；不是文档时为 undefined。以点开头的文件名没有扩展名。 */
export function documentPreviewKind(path: string): DocumentPreviewKind | undefined {
  return KIND_BY_EXTENSION[extensionOf(path)];
}

/**
 * 是否走文档预览分支。文件查看面板据此决定不按普通文件读内容：PDF 动辄几十 MB，
 * 既超过文件查看 10MB 的读取上限，读进来也只会被当成二进制。
 */
export function isDocumentPreviewPath(path: string): boolean {
  return documentPreviewKind(path) !== undefined;
}

/** pptx 由宿主插件渲染；ppt 是旧的二进制格式，officecli 不支持，同旧版不预览。 */
export function isPptxPath(path: string): boolean {
  return extensionOf(path) === "pptx";
}

/** 宿主 @ftai/plugin-documents 的失败；找不到 officecli 单独标出，界面按不支持预览显示而不是报错。 */
export function documentsFailure(code: string): DocumentPreviewErrorCode | "engineUnavailable" {
  switch (code) {
    case "ftai-documents/engine-unavailable":
      return "engineUnavailable";
    case "ftai-documents/not-found":
      return "notFound";
    case "ftai-documents/is-directory":
      return "isDirectory";
    case "ftai-documents/too-large":
      return "tooLarge";
    case "ftai-documents/unsupported":
    case "ftai-documents/too-many-pages":
      return "unsupportedFormat";
    case "ftai-documents/parse-failed":
      return "parseFailed";
    case "ftai-documents/render-failed":
      return "renderFailed";
    // 其余（路径不合法、插件没挂上、连接断开）对用户来说只是「读不出来」
    default:
      return "readFailed";
  }
}
