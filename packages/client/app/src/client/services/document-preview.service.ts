import {
  documentPreviewKind,
  documentsFailure,
  isPptxPath,
  MAX_DOCUMENT_PREVIEW_BYTES,
  type DocumentPreviewErrorCode,
  type DocumentPreviewKind,
} from "@/lib/document-preview";
import { ftaiDocuments } from "./rust/documents.rust";
import { ftaiFiles } from "./rust/files.rust";

/** 一页的原始尺寸（点）。界面在渲染出图之前就用它撑出每页的高度。 */
export interface DocumentPreviewPage {
  readonly number: number;
  readonly widthPt: number;
  readonly heightPt: number;
}

/** 渲染好的一页：幻灯片是放进沙箱 iframe 的 HTML 文档，PDF 是 PNG 的 data URL。 */
export interface RenderedPreviewPage {
  readonly number: number;
  readonly content: string;
}

/** 打开着的一份文档。用完调用 `close`：PDF 占着一个 Worker。 */
export interface DocumentPreview {
  readonly kind: DocumentPreviewKind;
  /** false：已识别的文档但不能渲染（Word、Excel、ppt，或找不到随包的 officecli），界面引导用系统应用打开。 */
  readonly renderable: boolean;
  readonly pages: readonly DocumentPreviewPage[];
  /**
   * 渲染指定的页。
   * @param pages - 1 起的页码；幻灯片一次最多 8 张。
   * @param scale - 像素 / 点（PDF 用；幻灯片是矢量的 HTML，忽略）。
   * @param signal - 换文件或缩放时中止，在跑的绘制与 officecli 随之结束。
   */
  render(pages: readonly number[], scale: number, signal: AbortSignal): Promise<RenderedPreviewPage[]>;
  close(): void;
}

/** 打开或渲染失败；`code` 对应 `sidePanel.preview.errors.*`，`detail` 是底层的失败，供日志使用。 */
export class DocumentPreviewError extends Error {
  constructor(readonly code: DocumentPreviewErrorCode, readonly detail?: unknown) {
    super(`document preview failed: ${code}`);
    this.name = "DocumentPreviewError";
  }
}

function unrenderable(kind: DocumentPreviewKind): DocumentPreview {
  return { kind, renderable: false, pages: [], render: async () => [], close: () => {} };
}

/**
 * 确认文件在、不是目录、不超过上限。读不到元数据时按不存在处理，同文件查看面板。
 * @throws DocumentPreviewError
 */
async function checkFile(path: string): Promise<void> {
  let metadata;
  try {
    metadata = await ftaiFiles.stat(path);
  } catch (cause) {
    throw new DocumentPreviewError("notFound", cause);
  }
  if (metadata.isDirectory) throw new DocumentPreviewError("isDirectory");
  if (metadata.size > MAX_DOCUMENT_PREVIEW_BYTES) throw new DocumentPreviewError("tooLarge");
}

/** PDF：整份读进来交给 pdf.js（旧版同样整份读进内存）；pdf.js 打开文档时才加载。 */
async function openPdf(path: string): Promise<DocumentPreview> {
  await checkFile(path);
  let data;
  try {
    data = (await ftaiFiles.read(path)).data;
  } catch (cause) {
    throw new DocumentPreviewError("readFailed", cause);
  }
  const { openPdfDocument } = await import("@/lib/pdf-document");
  let document;
  try {
    document = await openPdfDocument(data);
  } catch (cause) {
    throw new DocumentPreviewError("parseFailed", cause);
  }
  return {
    kind: "pdf",
    renderable: true,
    pages: document.pages,
    async render(pages, scale, signal) {
      // 逐页画：Worker 本来就是一份一份解析，并发只会让先进入视口的那页更晚出来
      const rendered: RenderedPreviewPage[] = [];
      for (const number of pages) {
        rendered.push({ number, content: await document.renderPage(number, scale, signal) });
      }
      return rendered;
    },
    close: () => { document.close(); },
  };
}

/** pptx：张数、画布尺寸与逐张 HTML 都由宿主插件调 officecli 得到；找不到 officecli 时按不能渲染处理。 */
async function openSlides(path: string, signal: AbortSignal): Promise<DocumentPreview> {
  let result;
  try {
    result = await (await ftaiDocuments()).slideDeck(path, signal);
  } catch (cause) {
    throw new DocumentPreviewError("readFailed", cause);
  }
  if (!result.ok) {
    const failure = documentsFailure(result.error.code);
    if (failure === "engineUnavailable") return unrenderable("powerpoint");
    throw new DocumentPreviewError(failure, result.error);
  }
  const { count, widthPt, heightPt } = result.value;
  return {
    kind: "powerpoint",
    renderable: true,
    pages: Array.from({ length: count }, (_, index) => ({ number: index + 1, widthPt, heightPt })),
    async render(pages, _scale, renderSignal) {
      const rendered = await (await ftaiDocuments()).renderSlides(path, [...pages], renderSignal);
      if (!rendered.ok) throw new DocumentPreviewError("renderFailed", rendered.error);
      return rendered.value.map((slide) => ({ number: slide.number, content: slide.html }));
    },
    close: () => {},
  };
}

/**
 * 右栏文档预览：打开一份文档，之后按需逐页渲染。PDF 在渲染进程用 pdf.js 画，pptx 经宿主插件
 * @ftai/plugin-documents 调随包的 officecli 转 HTML（取代 app-server 的 `document/preview*`）。
 */
export const documentPreviewService = {
  /**
   * @param signal - 换文件时中止。
   * @throws DocumentPreviewError 不是文档、不存在、是目录、超过上限、读不出来或解析失败；中止时抛 `signal.reason`。
   */
  async open(path: string, signal: AbortSignal): Promise<DocumentPreview> {
    const kind = documentPreviewKind(path);
    if (kind === undefined) throw new DocumentPreviewError("unsupportedFormat");
    let preview;
    if (kind === "pdf") preview = await openPdf(path);
    else if (isPptxPath(path)) preview = await openSlides(path, signal);
    else {
      await checkFile(path);
      preview = unrenderable(kind);
    }
    // 打开期间换了文件：没人会再关它，这里关掉（PDF 占着一个 Worker）
    if (signal.aborted) {
      preview.close();
      throw signal.reason;
    }
    return preview;
  },
};
