/**
 * 启动壳打成一个普通脚本 `dist/assets/shell.js`，由主进程的入口页引用（apps/electron/main/host/entry-page.ts）。
 * 平台模块（Cordis）打进来，只能有一份，否则插件之间的上下文对不上。
 * 打进产物的第三方包记在 `lib/client.packages.json`，与插件界面一半同一约定，许可声明据此列出（scripts/build/generate-license-notices.mjs）。
 */
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bundledPackages } from '@ftai/plugin-sdk/vite'
import { defineConfig } from 'vite'

/** 开源许可文本按独立静态文件随启动壳分发（由主进程经 ftai-app://app/assets/licenses/ 提供），避免打进 client.js 拖慢冷启动。 */
const LICENSE_SOURCE_DIR = join(import.meta.dirname, '..', 'app', 'src', 'client', 'assets', 'licenses')
const LICENSE_FILES = ['mpl-2.0.txt', 'third-party-notices.txt'] as const

export default defineConfig({
  publicDir: false,
  resolve: { dedupe: ['cordis'] },
  // 库模式不替换 process.env，打进来的依赖（cordis）靠它选择生产版
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  plugins: [{
    name: 'ftai-shell-packages',
    generateBundle(_options, bundle) {
      const moduleIds = Object.values(bundle).flatMap(output => (output.type === 'chunk' ? output.moduleIds : []))
      mkdirSync('lib', { recursive: true })
      writeFileSync('lib/client.packages.json', `${JSON.stringify(bundledPackages(moduleIds), null, 2)}\n`)
    },
    writeBundle() {
      const targetDir = join(import.meta.dirname, 'dist', 'assets', 'licenses')
      mkdirSync(targetDir, { recursive: true })
      for (const file of LICENSE_FILES) {
        copyFileSync(join(LICENSE_SOURCE_DIR, file), join(targetDir, file))
      }
    },
  }],
  build: {
    outDir: 'dist/assets',
    emptyOutDir: true,
    target: 'es2024',
    sourcemap: true,
    reportCompressedSize: false,
    lib: {
      entry: 'src/main.ts',
      formats: ['iife'],
      name: 'ftaiShell',
      fileName: () => 'shell.js',
    },
  },
})
