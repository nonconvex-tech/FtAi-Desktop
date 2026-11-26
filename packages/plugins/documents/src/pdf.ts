/**
 * documents 工具的 PDF 部分：文本抽取、按页渲染成 PNG、删页。旧版 Rust 用 lopdf 与 hayro，这里用 pdf.js（与右栏预览同一个库）。
 *
 * 在 worker 线程里执行（pdf-thread.ts）：解析与光栅化是同步的 CPU 工作，放在宿主主线程会卡住所有会话的推送。
 * 本模块会被 Node 直接以类型剥离的方式加载（测试里），不用参数属性、枚举这类需要编译的写法。
 *
 * 画布用 `@napi-rs/canvas`，由本插件依赖并交给 pdf.js：pdf.js 自带的 Node 画布工厂按它自己的位置找这个包，
 * 组合里它的这条可选依赖被裁掉了（根目录 pnpm-workspace.yaml 的 overrides，渲染进程用浏览器的 canvas）。
 * @module
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import { selectedPdfPages, type VisualDocument, type VisualPage } from './visual.ts'

/** pdf.js 的类型按浏览器的画布写，Node 画布按它的形状传入（宿主一半不带 DOM 类型）。 */
type RenderParameters = Parameters<PDFPageProxy['render']>[0]

/** 渲染倍率，同旧版：A4 约 900×1200 像素，够模型看清正文。 */
const RENDER_SCALE = 1.5

const require = createRequire(import.meta.url)
/** pdf.js 的字体、CMap 与图像解码器随包，按文件路径交给它（Node 里不联网，也不能用 URL 取）。 */
const PDFJS_ROOT = dirname(require.resolve('pdfjs-dist/package.json'))

type Canvas = import('@napi-rs/canvas').Canvas
type CanvasAndContext = { canvas: Canvas; context: import('@napi-rs/canvas').SKRSContext2D }

/**
 * Node 画布的 serif/sans-serif 不像 Chromium 那样自动回退到 CJK 字体（Windows 会画成方块）。
 * 只在 pdf.js 原有字体列表之后补系统已安装的中日韩字体，保留嵌入字体与拉丁字形的优先级；
 * 每个 PDF 任务独占 worker，在这里适配它的画布，不改全局字体别名或 pdf.js。
 */
function withFontFallback(context: CanvasAndContext['context']): CanvasAndContext['context'] {
  const { GlobalFonts } = require('@napi-rs/canvas') as typeof import('@napi-rs/canvas')
  const serif = ['Noto Serif CJK SC', 'Noto Serif SC', 'Source Han Serif SC', 'Songti SC', 'SimSun']
  const sans = ['Noto Sans CJK SC', 'Noto Sans SC', 'Source Han Sans SC', 'PingFang SC', 'Microsoft YaHei']
  const installed = (names: string[]): string => names.filter(name => GlobalFonts.has(name)).map(name => `"${name}"`).join(', ')
  const serifFallback = installed([...serif, ...sans])
  const sansFallback = installed([...sans, ...serif])
  const font = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(context), 'font')
  if (!font?.get || !font.set || !serifFallback) return context
  Object.defineProperty(context, 'font', {
    get: () => font.get!.call(context) as string,
    set: (value: string) => {
      const fallback = /(?:^|,)\s*serif\s*$/.test(value) ? serifFallback : sansFallback
      font.set!.call(context, `${value}, ${fallback}`)
    },
  })
  return context
}

/** pdf.js 要的画布工厂（形状同它的 BaseCanvasFactory）。 */
class NapiCanvasFactory {
  create(width: number, height: number): CanvasAndContext {
    const { createCanvas } = require('@napi-rs/canvas') as typeof import('@napi-rs/canvas')
    const canvas = createCanvas(Math.max(1, Math.ceil(width)), Math.max(1, Math.ceil(height)))
    return { canvas, context: withFontFallback(canvas.getContext('2d')) }
  }

  reset(target: CanvasAndContext, width: number, height: number): void {
    target.canvas.width = Math.max(1, Math.ceil(width))
    target.canvas.height = Math.max(1, Math.ceil(height))
  }

  destroy(target: CanvasAndContext): void {
    target.canvas.width = 0
    target.canvas.height = 0
  }
}

async function pdfjs(): Promise<typeof import('pdfjs-dist')> {
  // legacy 构建是 pdf.js 给 Node 的版本
  return await import(pathToFileURL(join(PDFJS_ROOT, 'legacy', 'build', 'pdf.mjs')).href) as typeof import('pdfjs-dist')
}

/** 打开一份 PDF；pdf.js 会占用传入的字节，所以传副本。 */
async function open(bytes: Uint8Array): Promise<{ document: PDFDocumentProxy; close: () => Promise<void> }> {
  const { getDocument } = await pdfjs()
  const task = getDocument({
    data: bytes.slice(),
    CanvasFactory: NapiCanvasFactory,
    cMapUrl: `${join(PDFJS_ROOT, 'cmaps')}/`,
    cMapPacked: true,
    standardFontDataUrl: `${join(PDFJS_ROOT, 'standard_fonts')}/`,
    wasmUrl: `${join(PDFJS_ROOT, 'wasm')}/`,
    verbosity: 0,
  })
  const document = await task.promise
  return { document, close: () => task.destroy() }
}

/** 全文的文本，逐页拼接、按 pdf.js 的换行标记分行。 */
export async function pdfText(bytes: Uint8Array): Promise<string> {
  const { document, close } = await open(bytes)
  try {
    const pages: string[] = []
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number)
      const content = await page.getTextContent()
      pages.push(content.items.map(item => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join(''))
      page.cleanup()
    }
    return pages.join('\n')
  } finally {
    await close()
  }
}

/**
 * 按页渲染成 PNG（白底：PDF 页面本身没有背景）。
 * @param requested - 1 起的页码；不给时前 8 页。
 * @throws Error 页码超出、渲染失败或一页也没有。
 */
export async function renderPdf(bytes: Uint8Array, requested: readonly number[] | undefined): Promise<VisualDocument> {
  const { document, close } = await open(bytes)
  try {
    const total = document.numPages
    const pages: VisualPage[] = []
    for (const number of selectedPdfPages(total, requested)) {
      const page = await document.getPage(number)
      const viewport = page.getViewport({ scale: RENDER_SCALE })
      const target = new NapiCanvasFactory().create(viewport.width, viewport.height)
      target.context.fillStyle = '#ffffff'
      target.context.fillRect(0, 0, target.canvas.width, target.canvas.height)
      await page.render({
        canvas: target.canvas as unknown as RenderParameters['canvas'],
        canvasContext: target.context as unknown as RenderParameters['canvasContext'],
        viewport,
      }).promise
      pages.push({ number, label: `Page ${String(number)} of ${String(total)}`, png: target.canvas.toBuffer('image/png') })
      page.cleanup()
    }
    if (pages.length === 0) throw new Error('PDF rendered no pages')
    return { pages, totalUnits: total, hasMore: requested === undefined && total > pages.length }
  } finally {
    await close()
  }
}

/**
 * 删掉指定的页，其余照原样另存。
 * @param pages - 1 起、升序去重的页码。
 * @throws Error 页码超出（`page_out_of_range:<总页数>`）或要删掉全部页（`cannot_delete_all_pages`），同旧版。
 */
export async function deletePdfPages(bytes: Uint8Array, pages: readonly number[]): Promise<Uint8Array> {
  const { document, close } = await open(bytes)
  try {
    const total = document.numPages
    if (pages.some(page => page < 1 || page > total)) throw new Error(`page_out_of_range:${String(total)}`)
    if (pages.length === total) throw new Error('cannot_delete_all_pages')
    return await document.extractPages([{ document: null, excludePages: pages.map(page => page - 1) }])
  } finally {
    await close()
  }
}
