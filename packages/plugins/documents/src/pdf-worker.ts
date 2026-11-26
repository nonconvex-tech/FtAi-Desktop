/**
 * PDF 任务的 worker 线程入口（pdf-thread.ts 起线程）：按 `workerData` 做一件事，把结果发回主线程。
 * @module
 */
import { parentPort, workerData } from 'node:worker_threads'
import { deletePdfPages, pdfText, renderPdf } from './pdf.ts'
import type { PdfJob, PdfJobReply } from './pdf-thread.ts'

const job = workerData as PdfJob
let reply: PdfJobReply
try {
  const value = job.kind === 'text'
    ? await pdfText(job.bytes)
    : job.kind === 'render' ? await renderPdf(job.bytes, job.pages) : await deletePdfPages(job.bytes, job.pages)
  reply = { ok: true, value }
} catch (error) {
  reply = { ok: false, message: error instanceof Error ? error.message : String(error) }
}
parentPort?.postMessage(reply)
