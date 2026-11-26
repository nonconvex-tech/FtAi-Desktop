#!/usr/bin/env node
/**
 * 在 Electron 的 Node 模式下跑单测，与宿主同一运行时（主进程以 ELECTRON_RUN_AS_NODE 起宿主子进程）。
 * Electron 自带的 Node 用 BoringSSL，算法支持与普通 Node 不同：chacha20-poly1305 普通 Node 有、Electron 没有，
 * 只在普通 Node 里跑的单测全过，真宿主却在手机配对后一发加密帧就崩。
 * vitest 的工作进程沿用主进程的可执行文件与环境变量，也跑在 Electron 里；tests/e2e.test.ts 有一条用例核对这一点。
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
// 在 Node 里 require('electron') 得到可执行文件的路径（二进制缺失时它会先下载）
const electron = require('electron')
const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs')

const result = spawnSync(electron, [vitest, 'run', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
})
if (result.error !== undefined) throw result.error
process.exit(result.status ?? 1)
