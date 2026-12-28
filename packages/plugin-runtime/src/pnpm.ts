/**
 * 安装插件用的 pnpm 进程的入口：桌面端主进程以 Electron 的 `utilityProcess` 起它，命令行参数就是给 pnpm 的参数，标准输出与标准错误
 * 由主进程转给宿主。
 *
 * pnpm 放在 worker 里跑：它做完事只设退出码、等事件循环空了自己结束，而 `utilityProcess` 不会因为没事可做就退出。worker 结束时
 * 带着退出码结束整个进程。
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isMainThread, Worker, workerData } from 'node:worker_threads'

if (isMainThread) {
  const worker = new Worker(fileURLToPath(import.meta.url), { workerData: process.argv.slice(2) })
  worker.on('error', (error) => { console.error(error) })
  worker.on('exit', (code) => {
    // 管道的写入是异步的，等写完再退出，报错的最后几行才不会丢
    process.stdout.write('', () => { process.stderr.write('', () => { process.exit(code) }) })
  })
} else {
  // pnpm 的包只导出它的 package.json
  const entry = join(dirname(createRequire(import.meta.url).resolve('pnpm')), 'bin', 'pnpm.mjs')
  process.argv = [process.execPath, entry, ...(workerData as string[])]
  await import(pathToFileURL(entry).href)
}
