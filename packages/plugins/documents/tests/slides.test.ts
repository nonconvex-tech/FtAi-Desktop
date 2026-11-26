import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteError } from '@ftai/plugin-sdk/host'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MAX_PREVIEW_BYTES, previewTarget, renderSlides, slideDeck, slideSize, stripViewerChrome } from '../src/slides.ts'

async function errorCode(pending: Promise<unknown>): Promise<string | undefined> {
  try {
    await pending
  } catch (error) {
    return error instanceof RemoteError ? error.code : undefined
  }
  return undefined
}

/** 仓库里 `pnpm prepare:officecli` 拉下来的 officecli；没有时跳过真实转换的用例。 */
function localOfficecli(): string | undefined {
  if (process.env.FTAI_OFFICECLI_BIN !== undefined) return process.env.FTAI_OFFICECLI_BIN
  const binaries = join(import.meta.dirname, '..', '..', '..', '..', 'binaries')
  if (!existsSync(binaries)) return undefined
  const name = readdirSync(binaries).find(file => file === 'officecli' || file === 'officecli.exe' || file.startsWith('officecli-'))
  return name === undefined ? undefined : join(binaries, name)
}

const root = mkdtempSync(join(tmpdir(), 'ftai-documents-'))
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

describe('幻灯片 HTML 的外壳', () => {
  it('根元素加上 headless，覆盖样式插在 </head> 前', () => {
    const html = stripViewerChrome('<!DOCTYPE html><html lang="en-US"><head><style>a{}</style></head><body></body></html>')
    expect(html.startsWith('<!DOCTYPE html><html class="headless" lang="en-US"><head><style>a{}</style><style>')).toBe(true)
    expect(html).toContain('</style></head><body>')
    expect(html.endsWith('</script></body></html>')).toBe(true)
    expect(html).toContain('.slide-label { display:none !important; }')
  })
})

describe('画布尺寸', () => {
  it('只读 <p:sldSz>，EMU 换成点', () => {
    const xml = '<p:presentation><p:notesSz cx="1" cy="1" /><p:sldSz cx="12192000" cy="6858000" type="custom" /></p:presentation>'
    expect(slideSize(xml)).toEqual({ widthPt: 960, heightPt: 540 })
  })

  it('没有或不合法时为 undefined', () => {
    expect(slideSize('<p:presentation />')).toBeUndefined()
    expect(slideSize('<p:sldSz cx="0" cy="6858000"/>')).toBeUndefined()
    expect(slideSize('<p:sldSz cy="6858000"/>')).toBeUndefined()
  })
})

describe('预览的文件', () => {
  it('要求绝对路径、pptx、存在、不是目录、不超过上限', async () => {
    const file = join(root, 'deck.PPTX')
    writeFileSync(file, 'x')
    await expect(previewTarget(file)).resolves.toBe(file)
    expect(await errorCode(previewTarget('deck.pptx'))).toBe('ftai-documents/invalid-path')
    expect(await errorCode(previewTarget(join(root, 'deck.ppt')))).toBe('ftai-documents/unsupported')
    expect(await errorCode(previewTarget(join(root, 'missing.pptx')))).toBe('ftai-documents/not-found')
    mkdirSync(join(root, 'folder.pptx'))
    expect(await errorCode(previewTarget(join(root, 'folder.pptx')))).toBe('ftai-documents/is-directory')
    const large = join(root, 'large.pptx')
    writeFileSync(large, '')
    // 稀疏文件，不真正占用磁盘
    truncateSync(large, MAX_PREVIEW_BYTES + 1)
    expect(await errorCode(previewTarget(large))).toBe('ftai-documents/too-large')
  })

  it('一次的张数与页码在调用 officecli 之前检查', async () => {
    const file = join(root, 'pages.pptx')
    writeFileSync(file, 'x')
    const signal = AbortSignal.timeout(10_000)
    await expect(renderSlides('/nonexistent/officecli', file, [], signal)).resolves.toEqual([])
    expect(await errorCode(renderSlides('/nonexistent/officecli', file, [1, 2, 3, 4, 5, 6, 7, 8, 9], signal))).toBe('ftai-documents/too-many-pages')
    expect(await errorCode(renderSlides('/nonexistent/officecli', file, [0], signal))).toBe('ftai-documents/render-failed')
    expect(await errorCode(renderSlides('/nonexistent/officecli', file, [1.5], signal))).toBe('ftai-documents/render-failed')
  })
})

const officecli = localOfficecli()

describe.skipIf(officecli === undefined)('用随包的 officecli 转换', () => {
  const deck = join(root, '演示 文稿.pptx')
  const env = { ...process.env, OFFICECLI_SKIP_UPDATE: '1', OFFICECLI_NO_AUTO_INSTALL: '1', OFFICECLI_NO_AUTO_RESIDENT: '1' }

  beforeAll(() => {
    const cli = (...args: string[]) => execFileSync(officecli!, args, { env })
    cli('create', deck)
    cli('add', deck, '/', '--type', 'slide', '--prop', 'title=第一页标题')
    cli('add', deck, '/', '--type', 'slide', '--prop', 'title=Second slide')
  })

  it('取张数与画布尺寸', async () => {
    await expect(slideDeck(officecli!, deck, AbortSignal.timeout(60_000))).resolves.toEqual({ count: 2, widthPt: 960, heightPt: 540 })
  })

  it('逐张导出 HTML 并去掉查看器外壳', async () => {
    const slides = await renderSlides(officecli!, deck, [2, 1], AbortSignal.timeout(60_000))
    expect(slides.map(slide => slide.number)).toEqual([2, 1])
    expect(slides[1]!.html).toContain('<html class="headless"')
    expect(slides[1]!.html).toContain('第一页标题')
    expect(slides[0]!.html).toContain('Second slide')
  }, 60_000)

  it('页码越界与文件损坏按失败返回', async () => {
    expect(await errorCode(renderSlides(officecli!, deck, [3], AbortSignal.timeout(60_000)))).toBe('ftai-documents/render-failed')
    const broken = join(root, 'broken.pptx')
    writeFileSync(broken, 'not a zip')
    expect(await errorCode(slideDeck(officecli!, broken, AbortSignal.timeout(60_000)))).toBe('ftai-documents/parse-failed')
  }, 60_000)
})
