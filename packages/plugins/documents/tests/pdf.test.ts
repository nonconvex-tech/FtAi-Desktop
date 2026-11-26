/**
 * PDF 的文本、按页渲染与删页，经 worker 线程执行（同工具里的用法）；页码规则是纯函数。
 */
import { describe, expect, it } from 'vitest'
import { runPdfJob } from '../src/pdf-thread.ts'
import { selectedPdfPages, validPageRequest } from '../src/visual.ts'
import { minimalPdf, PNG_SIGNATURE } from './fixtures.ts'
import { createCanvas, loadImage } from '@napi-rs/canvas'

const signal = (): AbortSignal => AbortSignal.timeout(60_000)

describe('PDF', () => {
  it.skipIf(process.platform !== 'win32')('Windows 未嵌入的中文字体使用系统回退，字形不能全部变成相同方块', async () => {
    const bytes = minimalPdf(['中文测'], { cjk: true })
    const result = await runPdfJob({ kind: 'render', bytes, pages: [1] }, signal())
    const image = await loadImage(Buffer.from(result.pages[0]!.png))
    const context = createCanvas(image.width, image.height).getContext('2d')
    context.drawImage(image, 0, 0)
    // fixture 每字 24pt，1.5 倍渲染后独占 36px；缺字时三个相同方块的像素量完全相同。
    const ink = [0, 1, 2].map(index => {
      const { data } = context.getImageData(108 + index * 36, 65, 36, 50)
      return Array.from({ length: data.length / 4 }, (_, pixel) => data[pixel * 4]! < 128 ? 1 : 0).reduce<number>((sum, pixel) => sum + pixel, 0)
    })
    expect(ink.every(count => count > 50)).toBe(true)
    expect(new Set(ink).size).toBe(3)
    expect(await runPdfJob({ kind: 'text', bytes }, signal())).toContain('中文测')
  })

  it('文本逐页拼接', async () => {
    const text = await runPdfJob({ kind: 'text', bytes: minimalPdf(['page one', 'page two']) }, signal())
    expect(text.split('\n').map(line => line.trim()).filter(Boolean)).toEqual(['page one', 'page two'])
  })

  it('渲染：不指定页码给前几页，指定时升序去重；PNG 带页标签', async () => {
    const bytes = minimalPdf(['a', 'b', 'c'])
    const all = await runPdfJob({ kind: 'render', bytes, pages: undefined }, signal())
    expect(all.pages.map(page => page.label)).toEqual(['Page 1 of 3', 'Page 2 of 3', 'Page 3 of 3'])
    expect(all).toMatchObject({ totalUnits: 3, hasMore: false })
    expect([...all.pages[0]!.png.subarray(0, 4)]).toEqual(PNG_SIGNATURE)
    const picked = await runPdfJob({ kind: 'render', bytes, pages: [3, 1, 3] }, signal())
    expect(picked.pages.map(page => page.number)).toEqual([1, 3])
    await expect(runPdfJob({ kind: 'render', bytes, pages: [4] }, signal())).rejects.toThrow('page 4 is outside the document')
  })

  it('删页：其余照原样另存；不能全删，页码不能越界', async () => {
    const bytes = minimalPdf(['one', 'two', 'three'])
    const kept = await runPdfJob({ kind: 'delete-pages', bytes, pages: [2] }, signal())
    const text = await runPdfJob({ kind: 'text', bytes: kept }, signal())
    expect(text.split('\n').map(line => line.trim()).filter(Boolean)).toEqual(['one', 'three'])
    await expect(runPdfJob({ kind: 'delete-pages', bytes, pages: [1, 2, 3] }, signal())).rejects.toThrow('cannot_delete_all_pages')
    await expect(runPdfJob({ kind: 'delete-pages', bytes, pages: [5] }, signal())).rejects.toThrow('page_out_of_range:3')
  })

  it('不是 PDF 时失败；中止时以中止原因结束', async () => {
    await expect(runPdfJob({ kind: 'text', bytes: Buffer.from('not a pdf') }, signal())).rejects.toThrow()
    const controller = new AbortController()
    const running = runPdfJob({ kind: 'text', bytes: minimalPdf(['x']) }, controller.signal)
    controller.abort(new Error('turn interrupted'))
    await expect(running).rejects.toThrow('turn interrupted')
  })

  it('页码：1 起、1 到 16 个；不指定时前 8 页', () => {
    expect([undefined, [1], [16, 2]].map(validPageRequest)).toEqual([true, true, true])
    expect([[], [0], [1.5], Array.from({ length: 17 }, (_, i) => i + 1)].map(validPageRequest)).toEqual([false, false, false, false])
    expect(selectedPdfPages(20, undefined)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(selectedPdfPages(3, undefined)).toEqual([1, 2, 3])
  })
})
