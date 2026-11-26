/**
 * 在 worker 线程里跑 PDF 任务（为什么见 pdf.ts）：每个任务起一个线程，做完即退出（同旧版每次在 blocking 池里跑一次）；
 * 工具调用中止或超时时结束线程。
 * @module
 */
import { Worker } from 'node:worker_threads'
import type { VisualDocument } from './visual.ts'

export type PdfJob =
  | { readonly kind: 'text'; readonly bytes: Uint8Array }
  | { readonly kind: 'render'; readonly bytes: Uint8Array; readonly pages: readonly number[] | undefined }
  | { readonly kind: 'delete-pages'; readonly bytes: Uint8Array; readonly pages: readonly number[] }

export type PdfJobValue<J extends PdfJob> = J extends { kind: 'text' } ? string : J extends { kind: 'render' } ? VisualDocument : Uint8Array

/** worker 发回的结果；失败只带说明（错误对象跨线程会丢掉类型）。 */
export type PdfJobReply = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string }

/** 一个任务的时限，同 officecli：特别大或损坏的文件不至于一直占着线程。 */
const TIMEOUT_MS = 120_000

// 构建产物里是 lib/pdf-worker.js；单测直接跑源码，Node 以类型剥离加载 .ts
const WORKER_URL = new URL(import.meta.url.endsWith('.ts') ? './pdf-worker.ts' : './pdf-worker.js', import.meta.url)

/**
 * 跑一个 PDF 任务。
 * @param job - 任务；字节复制给线程。
 * @param signal - 工具调用的中止信号。
 * @throws Error 任务失败（说明来自 pdf.ts）、超时或线程意外退出；中止时抛 `signal.reason`。
 */
export function runPdfJob<J extends PdfJob>(job: J, signal: AbortSignal): Promise<PdfJobValue<J>> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const worker = new Worker(WORKER_URL, { workerData: job })
    let settled = false
    const finish = (done: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
      void worker.terminate()
      done()
    }
    const timer = setTimeout(() => { finish(() => { reject(new Error(`PDF processing timed out after ${String(TIMEOUT_MS)} ms`)) }) }, TIMEOUT_MS)
    const aborted = (): void => { finish(() => { reject(signal.reason) }) }
    signal.addEventListener('abort', aborted, { once: true })
    worker.once('message', (reply: PdfJobReply) => {
      finish(() => { if (reply.ok) resolve(reply.value as PdfJobValue<J>); else reject(new Error(reply.message)) })
    })
    worker.once('error', (error) => { finish(() => { reject(error) }) })
    worker.once('exit', (code) => { finish(() => { reject(new Error(`PDF worker exited with code ${String(code)}`)) }) })
  })
}
