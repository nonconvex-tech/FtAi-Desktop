/** Windows Edge 的启动器退出不代表截图完成；只在完整 PNG 落盘后释放 HTML 与独立临时 profile。 */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { chromium, type BrowserContext, type Page } from 'playwright-core'

/** 只找已安装的 Edge，不安装浏览器，也不修改用户的 PATH 或浏览器配置。 */
async function installedEdge(): Promise<string> {
  for (const root of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
    if (!root) continue
    const path = join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    if ((await stat(path).catch(() => undefined))?.isFile()) return path
  }
  throw new Error('Edge executable not found')
}

/**
 * 启动器已经退出时 taskkill /PID 启动器找不到真正的浏览器。仅匹配本任务随机 profile 的进程，
 * 再结束它的子进程树；禁止按进程名称批量结束 Edge，避免影响用户已打开的窗口。
 * 参数经 stdin 的 base64 传入固定脚本，不把路径插进 PowerShell 源码。
 */
async function stopProfile(profile: string): Promise<void> {
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$profilePath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$markers = @(('--user-data-dir=' + $profilePath), ('--user-data-dir="' + $profilePath + '"'))
$quiet = 0
$watch = [Diagnostics.Stopwatch]::StartNew()
# 子进程可能在启动器退出后才出现；连续观察安静窗口，不能只杀一次快照就释放目录。
for ($attempt = 0; $attempt -lt 20; $attempt++) {
  $owned = @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object {
    $line = $_.CommandLine
    $line -and (@($markers | Where-Object { $line.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -gt 0)
  })
  if ($owned.Count -eq 0) { $quiet++ } else { $quiet = 0 }
  foreach ($browser in $owned) {
    # 截图完成后进程会自行退出；快照里的 PID 可能已消失，交给下一次快照核对，不能把 taskkill 的竞态当作失败。
    $ErrorActionPreference = 'SilentlyContinue'
    & "$env:SystemRoot\\System32\\taskkill.exe" /PID $browser.ProcessId /T /F 2>$null | Out-Null
    $ErrorActionPreference = 'Stop'
  }
  if ($quiet -ge 3 -and $watch.ElapsedMilliseconds -ge 1000) { exit 0 }
  Start-Sleep -Milliseconds 150
}
throw 'Edge profile processes did not stop'
`
  const binary = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'],
    })
    let detail = ''
    child.stderr.on('data', (chunk: Buffer) => { detail = (detail + chunk.toString()).slice(-4000) })
    const timer = setTimeout(() => { child.kill(); reject(new Error('Edge profile cleanup timed out')) }, 10_000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(detail || `Edge profile cleanup exited ${String(code)}`))
    })
    child.stdin.on('error', () => { /* 提前退出的错误由 close/error 统一处理。 */ })
    child.stdin.end(Buffer.from(profile, 'utf8').toString('base64'))
  })
}

/** 校验 PNG 已写完而非仅创建了文件，同时核对请求的截图尺寸。 */
function completePng(bytes: Buffer, width: number, height: number): boolean {
  return bytes.length >= 45
    && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    && bytes.readUInt32BE(16) === width && bytes.readUInt32BE(20) === height
    && bytes.subarray(-12, -4).equals(Buffer.from('0000000049454e44', 'hex'))
}

/**
 * OfficeCLI 导出的单张 HTML → PNG。HTML 的生命周期由我们持有，规避 OfficeCLI v1.0.143
 * 在 Edge 启动器提前退出时误报失败并删掉 HTML 的竞态；不修改随包引擎或用户 Edge 设置。
 */
export async function captureHtmlWithEdge(html: string, width: number, height: number, signal: AbortSignal, timeoutMs = 30_000): Promise<Uint8Array> {
  signal.throwIfAborted()
  const binary = await installedEdge()
  const dir = await mkdtemp(join(tmpdir(), `ftai-edge-render-${String(process.pid)}-`))
  const profile = join(dir, 'profile')
  const target = join(dir, 'slide.html')
  const output = join(dir, 'slide.png')
  let child: ReturnType<typeof spawn> | undefined
  try {
    await writeFile(target, html)
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    deadline.throwIfAborted()
    child = spawn(binary, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
      `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
      `--window-size=${String(width)},${String(height)}`, '--virtual-time-budget=15000', '--timeout=20000',
      `--screenshot=${output}`, `${pathToFileURL(target).href}#screenshot`,
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let launchError: Error | undefined
    let exitCode: number | null = null
    let detail = ''
    child.on('error', error => { launchError = error })
    child.on('exit', code => { exitCode = code })
    child.stderr!.on('data', (chunk: Buffer) => { detail = (detail + chunk.toString()).slice(-4000) })
    while (true) {
      deadline.throwIfAborted()
      if (launchError) throw launchError
      const png = await readFile(output).catch((error: NodeJS.ErrnoException) => {
        // Windows 写 PNG 时可能独占文件；文件尚未出现或暂时锁住都继续等，仍受同一截止时间约束。
        if (!['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(error.code ?? '')) throw error
        return undefined
      })
      if (png && completePng(png, width, height)) return png
      if (exitCode !== null && exitCode !== 0) throw new Error(detail || `Edge launcher exited ${String(exitCode)}`)
      // ExitCode=0 可能只是启动器完成转交，不能据此判截图成功或失败。
      await delay(50, undefined, { signal: deadline })
    }
  } finally {
    if (child && child.exitCode === null) child.kill()
    await stopProfile(profile)
    // 只递归清理本函数在系统临时目录创建的目录，禁止接受外部路径作为清理目标。
    if (dirname(resolve(dir)) !== resolve(tmpdir()) || !basename(dir).startsWith('ftai-edge-render-')) throw new Error('invalid Edge temporary directory')
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}

/**
 * DOCX 的分页、XLSX 的工作表选择必须在真实排版后完成。只控制已安装的 Edge，
 * 使用本任务的临时 profile；core 不下载浏览器，也不接管用户已有的窗口或配置。
 */
export async function withEdgeHtml<T>(html: string, signal: AbortSignal, render: (page: Page) => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  const binary = await installedEdge()
  const dir = await mkdtemp(join(tmpdir(), `ftai-edge-render-${String(process.pid)}-`))
  const profile = join(dir, 'profile')
  const target = join(dir, 'document.html')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  let context: BrowserContext | undefined
  const aborted = (): void => { void context?.close().catch(() => undefined) }
  deadline.addEventListener('abort', aborted, { once: true })
  try {
    await writeFile(target, html)
    deadline.throwIfAborted()
    context = await chromium.launchPersistentContext(profile, {
      executablePath: binary, headless: true, viewport: { width: 1600, height: 1200 },
      timeout: 30_000, args: ['--no-first-run', '--no-default-browser-check'],
    })
    deadline.throwIfAborted()
    const page = context.pages()[0] ?? await context.newPage()
    await page.goto(`${pathToFileURL(target).href}#screenshot`, { waitUntil: 'load', timeout: 30_000 })
    await page.evaluate('document.fonts.ready.then(() => undefined)')
    return await render(page)
  } catch (error) {
    if (deadline.aborted) throw deadline.reason
    throw error
  } finally {
    deadline.removeEventListener('abort', aborted)
    await context?.close().catch(() => undefined)
    await stopProfile(profile)
    if (dirname(resolve(dir)) !== resolve(tmpdir()) || !basename(dir).startsWith('ftai-edge-render-')) throw new Error('invalid Edge temporary directory')
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}
