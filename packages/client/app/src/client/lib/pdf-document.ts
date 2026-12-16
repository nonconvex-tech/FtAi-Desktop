/**
 * 用 pdf.js 打开与渲染 PDF（右栏文档预览），取代旧版 app-server 在 Rust 里用 hayro 渲染。
 *
 * - 每份文档一个独占的 module Worker，源码来自构建时内联的 pdf.worker（见 vite.config.ts 的 pdfjsAssets），
 *   关闭文档时结束。Worker 出错时打开与渲染直接失败，不退回主线程解析。
 * - CMap、标准字体与图像解码器从内联的数据里取，不联网：`useWorkerFetch: false` 让 Worker 经主线程的工厂要数据。
 * - 只画位图：不执行 PDF 里的脚本，不渲染 XFA 表单，没有文字层（同旧版）。
 */
import { getDocument, PDFWorker, VerbosityLevel, type PDFDocumentLoadingTask } from "pdfjs-dist";
import { binaryData, workerSource } from "virtual:pdfjs-assets";
import { base64ToBytes } from "./base64";

/** 渲染倍率（像素 / 点）的区间，同旧版：A4 在 3× 时已是 2481×3508，再大单页位图的编码与内存都不划算。 */
const MIN_RENDER_SCALE = 0.5;
const MAX_RENDER_SCALE = 3;

/** 单页位图的像素上限：海报、工程图这类大幅面按倍率算会超出 canvas 的面积上限而画不出来，按面积再收一次。 */
const MAX_PAGE_PIXELS = 16_777_216;

/** 一页的原始尺寸（点，1pt = 1/72 inch），已计入页面旋转。 */
export interface PdfPageGeometry {
  /** 1 起的页码。 */
  readonly number: number;
  readonly widthPt: number;
  readonly heightPt: number;
}

export interface PdfDocument {
  readonly pages: readonly PdfPageGeometry[];
  /**
   * 把一页画成 PNG。
   * @param scale - 像素 / 点，钳到 [0.5, 3]。
   * @param signal - 中止时取消这一页的绘制。
   * @returns PNG 的 data URL。
   */
  renderPage(number: number, scale: number, signal: AbortSignal): Promise<string>;
  /** 释放文档与 Worker；之后不能再渲染。 */
  close(): void;
}

type BinaryDataKind = keyof typeof binaryData;

/** pdf.js 6 的 BinaryDataFactory 约定：按种类与文件名要字节。只从内联的数据里取。 */
class BundledBinaryData {
  async fetch({ kind, filename }: { kind: BinaryDataKind; filename: string }): Promise<Uint8Array> {
    const files = binaryData[kind];
    // 文件名来自 PDF 内容，只认自有属性（toString 之类原型上的名字不算）
    const data = Object.prototype.hasOwnProperty.call(files, filename) ? files[filename] : undefined;
    if (data === undefined) throw new Error(`pdf.js data is not bundled: ${kind}/${filename}`);
    return base64ToBytes(data);
  }
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => { if (blob) resolve(blob); else reject(new Error("canvas encoding failed")); }, "image/png");
  });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => { resolve(reader.result as string); };
    reader.onerror = () => { reject(reader.error ?? new Error("cannot read the rendered page")); };
    reader.readAsDataURL(blob);
  });
}

/**
 * 打开一份 PDF，并读出每一页的尺寸（界面要先撑出正确的滚动高度，再只渲染进入视口的页）。
 * @param data - 整份文件；Worker 拿走它，调用方之后不要再用。
 * @throws Error 文件不是 PDF、已损坏、加了密码，或 Worker 起不来。
 */
export async function openPdfDocument(data: Uint8Array): Promise<PdfDocument> {
  const url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
  const worker = new Worker(url, { type: "module", name: "ftai-pdf" });
  const bridge = PDFWorker.create({ port: worker });
  let workerFailed = false;
  // Worker 出错后 pdf.js 的请求永远等不到回应，所以打开与每次渲染都和它赛跑
  const failed = new Promise<never>((_, reject) => {
    worker.addEventListener("error", (event) => {
      workerFailed = true;
      reject(new Error(`pdf.js worker failed: ${event.message}`));
    }, { once: true });
  });
  failed.catch(() => {});
  const raceWorker = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, failed]);
  let loading: PDFDocumentLoadingTask | undefined;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    const release = (): void => {
      bridge.destroy();
      worker.terminate();
      URL.revokeObjectURL(url);
    };
    // Worker 已经出错时 destroy 等不到回应，直接结束
    if (loading === undefined || workerFailed) release();
    else void loading.destroy().catch(() => {}).finally(release);
  };

  try {
    loading = getDocument({
      data,
      worker: bridge,
      BinaryDataFactory: BundledBinaryData,
      useWorkerFetch: false,
      cMapPacked: true,
      enableXfa: false,
      // 字体等可恢复的问题 pdf.js 会照常画出来，警告只会刷屏
      verbosity: VerbosityLevel.ERRORS,
    });
    const pdf = await raceWorker(loading.promise);
    const pages = await raceWorker(Promise.all(Array.from({ length: pdf.numPages }, async (_, index) => {
      const page = await pdf.getPage(index + 1);
      const { width, height } = page.getViewport({ scale: 1 });
      page.cleanup();
      return { number: index + 1, widthPt: width, heightPt: height };
    })));

    const renderPage = async (number: number, scale: number, signal: AbortSignal): Promise<string> => {
      signal.throwIfAborted();
      const page = await raceWorker(pdf.getPage(number));
      try {
        const natural = page.getViewport({ scale: 1 });
        const clamped = Math.min(Math.max(scale, MIN_RENDER_SCALE), MAX_RENDER_SCALE);
        const viewport = page.getViewport({
          scale: Math.min(clamped, Math.sqrt(MAX_PAGE_PIXELS / (natural.width * natural.height))),
        });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        const task = page.render({ canvas, viewport });
        const cancel = (): void => { task.cancel(); };
        signal.addEventListener("abort", cancel, { once: true });
        try {
          await raceWorker(task.promise);
        } finally {
          signal.removeEventListener("abort", cancel);
        }
        signal.throwIfAborted();
        const png = await canvasToPng(canvas);
        // 编码完就释放 canvas 的位图，不等 GC
        canvas.width = 0;
        canvas.height = 0;
        return await blobToDataUrl(png);
      } finally {
        page.cleanup();
      }
    };
    return { pages, renderPage, close };
  } catch (error) {
    close();
    throw error;
  }
}
