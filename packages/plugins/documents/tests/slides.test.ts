import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteError } from '@ftai/plugin-sdk/host'
import { afterAll, describe, expect, it } from 'vitest'
import { MAX_PREVIEW_BYTES, previewTarget, renderSlides, slideSize } from '../src/slides.ts'

async function errorCode(pending: Promise<unknown>): Promise<string | undefined> {
  try {
    await pending
  } catch (error) {
    return error instanceof RemoteError ? error.code : undefined
  }
  return undefined
}

const root = mkdtempSync(join(tmpdir(), 'ftai-documents-'))
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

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
