/** OfficeCLI 负责 HTML 排版；Windows 上由应用等待排版完成，再截指定页或工作表。 */
import { withEdgeHtml } from './edge-screenshot.ts'
import { DocumentError, pageOutOfRangeError } from './formats.ts'
import { DEFAULT_VISUAL_PAGE_COUNT, type VisualDocument, type VisualPage } from './visual.ts'

export async function renderOfficeHtml(html: string, format: 'docx' | 'xlsx', requested: readonly number[] | undefined, signal: AbortSignal): Promise<VisualDocument> {
  return await withEdgeHtml(html, signal, async page => {
    if (format === 'docx') {
      // 不传 --page：必须先对整篇分页，不能把 OfficeCLI 的首页快捷路径误当成总页数。
      // 字体完成加载后再分页一次，避免字体替换改变换行、分页或页码。
      await page.evaluate("document.title = ''; if (typeof window._wordPaginate !== 'function') throw new Error('Word paginator unavailable'); window._wordPaginate()")
      await page.waitForFunction("document.title.startsWith('PAGES:')", undefined, { timeout: 30_000 })
    }
    const units = page.locator(format === 'docx' ? '.page' : '.sheet-content')
    const total = await units.count()
    if (total < 1) throw new DocumentError('office_render_failed', { message: 'no visual units', format })
    if (requested?.some(number => number < 1 || number > total)) throw pageOutOfRangeError(total)
    const selected = [...new Set(requested ?? Array.from({ length: Math.min(total, DEFAULT_VISUAL_PAGE_COUNT) }, (_, index) => index + 1))].sort((a, b) => a - b)
    const pages: VisualPage[] = []
    if (format === 'docx') {
      // 只截纸张盒子；去掉查看器阴影和缩放，并保留 OfficeCLI 的纸张尺寸与分页内容。
      await page.addStyleTag({ content: 'body { padding:0!important; } .page-wrapper { margin:0!important; transition:none!important; } .page { margin:0!important; box-shadow:none!important; border-radius:0!important; transform:none!important; } .page::before { border-radius:0!important; }' })
      await units.evaluateAll(`elements => elements.forEach(element => {
        element.style.height = element.style.minHeight;
        element.style.overflow = 'hidden';
        const scale = Math.min(1, 1920 / Math.max(element.offsetWidth, element.offsetHeight));
        element.style.setProperty('transform', 'scale(' + scale + ')', 'important');
        element.style.transformOrigin = 'top left';
      })`)
    } else {
      // 工作表是标签页而非打印分页；沿用 1600×1200 的截图视口，去掉文件名和标签栏。
      await page.addStyleTag({ content: '.file-title,.sheet-tabs { display:none!important; }' })
    }
    for (const number of selected) {
      signal.throwIfAborted()
      if (format === 'xlsx') await page.evaluate(`switchSheet(${String(number - 1)})`)
      else await units.evaluateAll(`elements => elements.forEach((element, index) => {
        element.closest('.page-wrapper').style.display = index === ${String(number - 1)} ? 'block' : 'none';
      })`)
      const png = format === 'docx'
        ? await units.nth(number - 1).screenshot({ type: 'png', animations: 'disabled', timeout: 30_000 })
        : await page.screenshot({ type: 'png', animations: 'disabled', timeout: 30_000 })
      pages.push({ number, label: `${format === 'docx' ? 'Page' : 'Sheet'} ${String(number)}`, png })
    }
    return { pages, totalUnits: total, hasMore: requested === undefined && total > pages.length }
  })
}
