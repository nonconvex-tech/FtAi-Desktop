/**
 * 视觉读取（documents_read 的 `mode: "visual"`，以及给 OCR 的页面图）共用的页数规则，同旧版。
 * PDF 在 worker 线程里渲染，本模块也被 worker 引用：只放类型、常量与纯函数。
 * @module
 */

/** 不指定页码时最多给前几页（页、工作表或幻灯片）。 */
export const DEFAULT_VISUAL_PAGE_COUNT = 8
/** 一次最多要几页。 */
export const MAX_VISUAL_PAGE_COUNT = 16

/** 渲染好的一页。 */
export interface VisualPage {
  /** 1 起的页码。 */
  readonly number: number
  /** 给模型的标签，如 `Page 2 of 5`、`Slide 3`。 */
  readonly label: string
  readonly png: Uint8Array
}

export interface VisualDocument {
  readonly pages: readonly VisualPage[]
  /** 总页数；部分 DOCX 渲染器不报告时为 undefined。 */
  readonly totalUnits: number | undefined
  /** 没指定页码、且还有没给的页。 */
  readonly hasMore: boolean
}

/**
 * 模型给的页码是否合法：1 起，1 到 16 个。
 * @returns 不合法时为 false（调用方报 `invalid_document_pages`）。
 */
export function validPageRequest(pages: readonly number[] | undefined): boolean {
  if (pages === undefined) return true
  return pages.length > 0 && pages.length <= MAX_VISUAL_PAGE_COUNT && pages.every(page => Number.isInteger(page) && page >= 1)
}

/**
 * PDF 要渲染的页（1 起、升序、去重）。没指定时给前 8 页。
 * @throws Error 页码超出文档（旧版同样作为处理失败的说明）。
 */
export function selectedPdfPages(total: number, requested: readonly number[] | undefined): number[] {
  if (requested === undefined) return Array.from({ length: Math.min(total, DEFAULT_VISUAL_PAGE_COUNT) }, (_, index) => index + 1)
  for (const page of requested) {
    if (page > total) throw new Error(`page ${String(page)} is outside the document`)
  }
  return [...new Set(requested)].sort((a, b) => a - b)
}
