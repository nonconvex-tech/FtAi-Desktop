import { beforeEach, describe, expect, it, vi } from "vitest";
import { documentPreviewKind, documentsFailure, isDocumentPreviewPath, isPptxPath } from "@/lib/document-preview";
import { DocumentPreviewError, documentPreviewService } from "@/services/document-preview.service";
import { fail as remoteFail, ok as remoteOk } from "./helpers/remote-result";
import { ok, rustError } from "./helpers/rust-host";

// 只替换宿主协议的文件方法、documents 的命名空间与 pdf.js（要浏览器的 Worker 与 canvas），其余用真实实现
const files = vi.hoisted(() => ({ stat: vi.fn(), read: vi.fn() }));
const documents = vi.hoisted(() => ({ slideDeck: vi.fn(), renderSlides: vi.fn() }));
const openPdfDocument = vi.hoisted(() => vi.fn());
vi.mock("@/services/rust/files.rust", () => ({ ftaiFiles: files }));
vi.mock("@/services/rust/documents.rust", () => ({ ftaiDocuments: async () => documents }));
vi.mock("@/lib/pdf-document", () => ({ openPdfDocument }));
beforeEach(() => vi.clearAllMocks());

function metadata(overrides: { isDirectory?: boolean; size?: number } = {}) {
  return { isDirectory: false, isFile: true, isSymlink: false, size: 10, createdAtMs: 0, modifiedAtMs: 0, ...overrides };
}

async function failureOf(pending: Promise<unknown>): Promise<string | undefined> {
  try {
    await pending;
  } catch (error) {
    return error instanceof DocumentPreviewError ? error.code : "other";
  }
  return undefined;
}

const signal = () => new AbortController().signal;

describe("文档格式", () => {
  it("按扩展名判断，大小写不敏感；以点开头的文件名没有扩展名", () => {
    expect(documentPreviewKind("/a/report.PDF")).toBe("pdf");
    expect(documentPreviewKind("C:\\Users\\a\\file.docx")).toBe("word");
    expect(documentPreviewKind("sheet.xls")).toBe("excel");
    expect(documentPreviewKind("deck.ppt")).toBe("powerpoint");
    expect(documentPreviewKind("/a/.pdf")).toBeUndefined();
    expect(isDocumentPreviewPath("readme.md")).toBe(false);
    expect(isDocumentPreviewPath("")).toBe(false);
    expect(isPptxPath("/a/Deck.PPTX")).toBe(true);
    expect(isPptxPath("/a/deck.ppt")).toBe(false);
  });

  it("宿主插件的失败映射到文案；找不到 officecli 单独标出", () => {
    expect(documentsFailure("ftai-documents/engine-unavailable")).toBe("engineUnavailable");
    expect(documentsFailure("ftai-documents/not-found")).toBe("notFound");
    expect(documentsFailure("ftai-documents/too-large")).toBe("tooLarge");
    expect(documentsFailure("ftai-documents/parse-failed")).toBe("parseFailed");
    expect(documentsFailure("ftai-documents/invalid-path")).toBe("readFailed");
    expect(documentsFailure("remote/unavailable")).toBe("readFailed");
  });
});

describe("打开文档", () => {
  it("不是文档时不支持；Word、Excel、ppt 在文件存在时打开为不能渲染", async () => {
    expect(await failureOf(documentPreviewService.open("/a/notes.md", signal()))).toBe("unsupportedFormat");
    files.stat.mockReturnValueOnce(ok(metadata()));
    const preview = await documentPreviewService.open("/a/deck.ppt", signal());
    expect(preview).toMatchObject({ kind: "powerpoint", renderable: false, pages: [] });
    expect(documents.slideDeck).not.toHaveBeenCalled();
    files.stat.mockRejectedValueOnce(rustError("ftai-files/unreadable", { path: "/a/gone.docx", message: "ENOENT" }));
    expect(await failureOf(documentPreviewService.open("/a/gone.docx", signal()))).toBe("notFound");
  });

  it("PDF 先查元数据：目录与超过 256MB 的不读", async () => {
    files.stat.mockReturnValueOnce(ok(metadata({ isDirectory: true })));
    expect(await failureOf(documentPreviewService.open("/a/dir.pdf", signal()))).toBe("isDirectory");
    files.stat.mockReturnValueOnce(ok(metadata({ size: 256 * 1024 * 1024 + 1 })));
    expect(await failureOf(documentPreviewService.open("/a/big.pdf", signal()))).toBe("tooLarge");
    expect(files.read).not.toHaveBeenCalled();
  });

  it("PDF 交给 pdf.js：页面尺寸照搬，逐页渲染，关闭时释放", async () => {
    const data = new Uint8Array([1, 2, 3]);
    files.stat.mockReturnValueOnce(ok(metadata()));
    files.read.mockReturnValueOnce(ok({ data }));
    const document = {
      pages: [{ number: 1, widthPt: 612, heightPt: 792 }, { number: 2, widthPt: 792, heightPt: 612 }],
      renderPage: vi.fn(async (number: number, scale: number) => `data:image/png;base64,${String(number)}@${String(scale)}`),
      close: vi.fn(),
    };
    openPdfDocument.mockResolvedValueOnce(document);
    const preview = await documentPreviewService.open("/a/report.pdf", signal());
    expect(openPdfDocument).toHaveBeenCalledWith(data);
    expect(preview).toMatchObject({ kind: "pdf", renderable: true, pages: document.pages });
    expect(await preview.render([2, 1], 2, signal())).toEqual([
      { number: 2, content: "data:image/png;base64,2@2" },
      { number: 1, content: "data:image/png;base64,1@2" },
    ]);
    preview.close();
    expect(document.close).toHaveBeenCalledOnce();
  });

  it("pdf.js 打不开时按解析失败", async () => {
    files.stat.mockReturnValueOnce(ok(metadata()));
    files.read.mockReturnValueOnce(ok({ data: new Uint8Array() }));
    openPdfDocument.mockRejectedValueOnce(new Error("Invalid PDF structure"));
    expect(await failureOf(documentPreviewService.open("/a/broken.pdf", signal()))).toBe("parseFailed");
  });

  it("打开期间换了文件：关掉已打开的文档并按中止返回", async () => {
    const controller = new AbortController();
    files.stat.mockReturnValueOnce(ok(metadata()));
    files.read.mockImplementationOnce(() => {
      controller.abort(new Error("switched"));
      return ok({ data: new Uint8Array() });
    });
    const document = { pages: [], renderPage: vi.fn(), close: vi.fn() };
    openPdfDocument.mockResolvedValueOnce(document);
    await expect(documentPreviewService.open("/a/report.pdf", controller.signal)).rejects.toThrow("switched");
    expect(document.close).toHaveBeenCalledOnce();
  });

  it("pptx 经宿主插件：每张同尺寸，渲染回 HTML", async () => {
    documents.slideDeck.mockReturnValueOnce(remoteOk({ count: 2, widthPt: 960, heightPt: 540 }));
    const preview = await documentPreviewService.open("/a/deck.pptx", signal());
    expect(preview).toMatchObject({
      kind: "powerpoint",
      renderable: true,
      pages: [{ number: 1, widthPt: 960, heightPt: 540 }, { number: 2, widthPt: 960, heightPt: 540 }],
    });
    documents.renderSlides.mockReturnValueOnce(remoteOk([{ number: 1, html: "<html>1</html>" }]));
    const renderSignal = signal();
    expect(await preview.render([1], 2, renderSignal)).toEqual([{ number: 1, content: "<html>1</html>" }]);
    expect(documents.renderSlides).toHaveBeenCalledWith("/a/deck.pptx", [1], renderSignal);
    documents.renderSlides.mockReturnValueOnce(remoteFail("ftai-documents/render-failed", { detail: "boom" }));
    expect(await failureOf(preview.render([2], 2, signal()))).toBe("renderFailed");
  });

  it("找不到 officecli 时 pptx 按不能渲染；其余失败照映射", async () => {
    documents.slideDeck.mockReturnValueOnce(remoteFail("ftai-documents/engine-unavailable", { path: "" }));
    expect(await documentPreviewService.open("/a/deck.pptx", signal())).toMatchObject({ renderable: false, pages: [] });
    documents.slideDeck.mockReturnValueOnce(remoteFail("ftai-documents/parse-failed", { detail: "corrupt" }));
    expect(await failureOf(documentPreviewService.open("/a/deck.pptx", signal()))).toBe("parseFailed");
  });
});
