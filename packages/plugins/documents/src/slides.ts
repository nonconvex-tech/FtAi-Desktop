/**
 * pptx 预览：张数、画布尺寸与逐张导出 HTML，移植自旧版 Rust `ext/documents/src/preview.rs`
 * 与 app-server 的 `document_preview_processor.rs`。
 *
 * 导出 HTML 而不是图片：位图截图一张要 3–4 秒，SVG 只要 0.17 秒但文本框、字号与字体都不对；
 * HTML 是 officecli 渲染器的原生输出（截图就是对它截屏），保真度与截图相同，一张约 0.2 秒。
 * 代价是要在浏览器里执行自带脚本完成版式适配，界面把它放进只许脚本的沙箱 iframe。
 */
import { stat } from 'node:fs/promises'
import { extname, isAbsolute } from 'node:path'
import { RemoteError } from '@ftai/plugin-sdk/host'
import { failureMessage, runOfficecli, type OfficecliOutput } from './officecli.ts'
import type { RenderedSlide, SlideDeck } from './types.ts'

/** 预览读取的单文件上限，同旧版（PDF 在界面里按同一上限）。 */
export const MAX_PREVIEW_BYTES = 256 * 1024 * 1024

/** 单次渲染的张数上限，同旧版；界面一次只要两张。 */
export const MAX_SLIDES_PER_REQUEST = 8

/** pptx 的 `<p:sldSz>` 以 EMU 记画布尺寸，1pt = 12700 EMU。 */
const EMU_PER_POINT = 12700

/**
 * 确认路径是一份不超过上限的 pptx（扩展名大小写不敏感，只认 pptx，同旧版：ppt 不能预览）。
 * @throws RemoteError `ftai-documents/invalid-path`、`not-found`、`is-directory`、`too-large`、`unsupported`。
 */
export async function previewTarget(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new RemoteError('ftai-documents/invalid-path', `path must be absolute: "${path}"`, { path })
  if (extname(path).toLowerCase() !== '.pptx') throw new RemoteError('ftai-documents/unsupported', `not a pptx file: "${path}"`, { path })
  let info
  try {
    info = await stat(path)
  } catch (error) {
    throw new RemoteError('ftai-documents/not-found', `cannot read "${path}": ${error instanceof Error ? error.message : String(error)}`, { path })
  }
  if (info.isDirectory()) throw new RemoteError('ftai-documents/is-directory', `"${path}" is a directory`, { path })
  if (info.size > MAX_PREVIEW_BYTES) throw new RemoteError('ftai-documents/too-large', `"${path}" is larger than ${String(MAX_PREVIEW_BYTES)} bytes`, { path, size: info.size })
  return path
}

/** officecli 的失败（起不来、超时、超限、非零退出）统一成一种错误码，原因放进 detail。 */
async function run(code: 'parse-failed' | 'render-failed', officecli: string, args: string[], signal: AbortSignal): Promise<OfficecliOutput> {
  let output
  try {
    output = await runOfficecli(officecli, args, signal)
  } catch (error) {
    if (signal.aborted) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new RemoteError(`ftai-documents/${code}`, detail, { detail })
  }
  if (!output.success) {
    const detail = failureMessage(output)
    throw new RemoteError(`ftai-documents/${code}`, detail || 'officecli failed', { detail })
  }
  return output
}

/**
 * 从 `raw <file> /presentation` 的输出里取 `<p:sldSz>` 的画布尺寸。
 * @returns 点；没有这个元素或尺寸不合法时为 undefined。
 */
export function slideSize(presentationXml: string): { widthPt: number; heightPt: number } | undefined {
  const element = /<p:sldSz\b[^>]*>/.exec(presentationXml)?.[0]
  if (element === undefined) return undefined
  const attribute = (name: string): number => Number(new RegExp(`\\b${name}="([^"]*)"`).exec(element)?.[1])
  const cx = attribute('cx')
  const cy = attribute('cy')
  if (!(cx > 0) || !(cy > 0)) return undefined
  return { widthPt: cx / EMU_PER_POINT, heightPt: cy / EMU_PER_POINT }
}

/**
 * 取张数与画布尺寸：两次便宜的调用（各约 0.2 秒），不渲染任何一张。
 * 界面先要知道有几张、每张多大，才能撑出正确的滚动高度、只渲染进入视口的那几张。
 * @throws RemoteError 见 {@link previewTarget}；officecli 失败或输出不合预期时为 `ftai-documents/parse-failed`。
 */
export async function slideDeck(officecli: string, path: string, signal: AbortSignal): Promise<SlideDeck> {
  const target = await previewTarget(path)
  const stats = await run('parse-failed', officecli, ['view', target, 'stats', '--json'], signal)
  let count: unknown
  let detail = ''
  try {
    const parsed = JSON.parse(stats.stdout) as { data?: { slides?: unknown }; error?: { error?: unknown } }
    count = parsed.data?.slides
    // 文件损坏时 officecli 以 0 退出、输出 success: false，说明在 error.error 里
    if (typeof parsed.error?.error === 'string') detail = parsed.error.error
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error)
  }
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
    throw new RemoteError('ftai-documents/parse-failed', detail || 'officecli did not report the slide count', { detail })
  }
  const presentation = await run('parse-failed', officecli, ['raw', target, '/presentation'], signal)
  const size = slideSize(presentation.stdout)
  if (size === undefined) throw new RemoteError('ftai-documents/parse-failed', 'the presentation has no valid slide size', { detail: '' })
  return { count, ...size }
}

/**
 * 逐张导出 HTML。officecli 一次只出一张（`--page 1-4` 也只渲染第一张），所以每张一个进程并发跑：
 * 耗时几乎都在进程启动与版式计算上，彼此不共享状态；调用方一次最多要个位数张，进程数可控。
 * 一张失败就结束其余进程，整批按失败返回。
 * @param pages - 1 起的页码，最多 {@link MAX_SLIDES_PER_REQUEST} 张。
 * @throws RemoteError 见 {@link previewTarget}；`ftai-documents/too-many-pages`；页码不合法、officecli 失败或没有输出 HTML 时为 `render-failed`。
 */
export async function renderSlides(officecli: string, path: string, pages: readonly number[], signal: AbortSignal): Promise<RenderedSlide[]> {
  if (pages.length === 0) return []
  if (pages.length > MAX_SLIDES_PER_REQUEST) {
    throw new RemoteError('ftai-documents/too-many-pages', `at most ${String(MAX_SLIDES_PER_REQUEST)} slides per request`, { count: pages.length })
  }
  const invalid = pages.find(page => !Number.isInteger(page) || page < 1)
  if (invalid !== undefined) throw new RemoteError('ftai-documents/render-failed', `invalid slide number: ${String(invalid)}`, { detail: '' })
  const target = await previewTarget(path)
  const batch = new AbortController()
  const batchSignal = AbortSignal.any([signal, batch.signal])
  try {
    return await Promise.all(pages.map(async (number) => {
      const output = await run('render-failed', officecli, ['view', target, 'html', '--page', String(number)], batchSignal)
      if (!output.stdout.includes('<html')) throw new RemoteError('ftai-documents/render-failed', `slide ${String(number)} rendered nothing`, { detail: '' })
      return { number, html: stripViewerChrome(output.stdout) }
    }))
  } finally {
    // 成功时进程都已结束，这里只对失败时还在跑的那几张起作用
    batch.abort()
  }
}

/** 注入在 `</head>` 前，优先级高于原有规则。 */
const VIEWER_OVERRIDES = '<style>'
  + 'html.headless, html.headless body { margin:0; padding:0; overflow:hidden; background:transparent; }'
  + 'html.headless .main { padding:0 !important; gap:0 !important; overflow:hidden !important; justify-content:flex-start !important; }'
  + 'html.headless .file-title, html.headless .slide-label { display:none !important; }'
  + 'html.headless .slide { box-shadow:none !important; border-radius:0 !important; }'
  + '</style>'

/**
 * iframe 可能在保活标签尚未显示时载入：officecli 首次读到宽度 0 会跳过缩放，
 * 标签之后再显示也不保证触发 window.resize。观察实际容器，让可见性和宽度变化都能重新适配。
 * 只调用查看器公开的缩放入口，不改它的版式逻辑，也不放宽 iframe 的独立源沙箱。
 */
const VIEWER_RESIZE = `<script>
(() => {
  const main = document.querySelector('.main');
  if (!main) return;
  let frame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (main.clientWidth > 0 && typeof window.scaleSlides === 'function') window.scaleSlides();
    });
  });
  observer.observe(main);
  window.addEventListener('pagehide', () => { observer.disconnect(); cancelAnimationFrame(frame); }, { once: true });
})();
</script>`

/**
 * 把导出的 HTML 收拾成只有一张幻灯片的样子，同旧版。
 *
 * officecli 给的是完整查看器：侧边栏、折叠按钮、页码、文件名标题、每张上方的「Slide N」标签，
 * 外层还有 20px 内边距和一个可滚动容器。嵌进预览面板时这些都是噪声，那个滚动容器还会让每个 iframe 自己再滚一层。
 * 侧边栏一类由样式表自带的 `html.headless` 分支去掉（officecli 截图就靠它），其余的靠补一段覆盖样式。
 */
export function stripViewerChrome(html: string): string {
  const start = html.indexOf('<html')
  let out = start === -1 ? html : `${html.slice(0, start)}<html class="headless"${html.slice(start + '<html'.length)}`
  const headEnd = out.indexOf('</head>')
  if (headEnd !== -1) out = out.slice(0, headEnd) + VIEWER_OVERRIDES + out.slice(headEnd)
  const bodyEnd = out.lastIndexOf('</body>')
  if (bodyEnd !== -1) out = out.slice(0, bodyEnd) + VIEWER_RESIZE + out.slice(bodyEnd)
  return out
}
