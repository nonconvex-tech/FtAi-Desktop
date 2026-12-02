/**
 * PDF 的文本与删页，经 worker 线程执行（同工具里的用法）；页码规则是纯函数。
 */
import { describe, expect, it } from 'vitest'
import { runPdfJob } from '../src/pdf-thread.ts'
import { selectedPdfPages, validPageRequest } from '../src/visual.ts'
import { minimalPdf } from './fixtures.ts'

const signal = (): AbortSignal => AbortSignal.timeout(60_000)

describe('PDF', () => {

  it('文本逐页拼接', async () => {
    const text = await runPdfJob({ kind: 'text', bytes: minimalPdf(['page one', 'page two']) }, signal())
    expect(text.split('\n').map(line => line.trim()).filter(Boolean)).toEqual(['page one', 'page two'])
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
