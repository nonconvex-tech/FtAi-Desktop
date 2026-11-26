#!/usr/bin/env node
/**
 * `ftai-migrate-plugin [包目录]`：把 0.12 写法的插件改成 SDK 2.0 的写法，确定的部分直接改，其余插 TODO（见移植指南）。
 * 包目录默认为当前目录。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { migratePlugin, PORTING_ROWS } from './migrate.ts'

if (process.argv.slice(2).some((arg) => arg === '--help' || arg === '-h')) {
  console.log('用法：ftai-migrate-plugin [包目录]\n把 0.12 写法的插件改成 SDK 2.0 的写法，确定的部分直接改，其余插 TODO(ftai-sdk-2)（见移植指南）。包目录默认为当前目录。')
  process.exit(0)
}

try {
  if (process.argv.length > 3) throw new Error('用法：ftai-migrate-plugin [包目录]')
  const sdk = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string; peerDependencies: Record<string, string> }
  const report = migratePlugin(resolve(process.argv[2] ?? '.'), sdk.version, sdk.peerDependencies.cordis!)
  for (const file of report.changed) console.log(`已改写 ${file}`)
  if (report.clientPortingRequired) console.warn('界面一半仍为 Vue，不能在 0.14 加载：本命令只迁移宿主与 remote，必须按移植指南手工改写 React 组件、正式 SDK 引用和 external 后再构建。')
  if (report.clientRewriteRequired) console.warn('界面一半是写给 0.12 自己界面的（dsh.client），FtAi 加载不了，没有写 ftai.client：插件后端照常能装能跑；照 React 移植说明重写界面一半之后，再在 package.json 里加 ftai.client。')
  for (const file of report.removed) console.log(`已删除 ${file}`)
  console.log(report.capabilities.length === 0
    ? '源码里没认出要声明的能力，ftai.capabilities 写了空列表；用到时宿主会报 plugin/capability-not-declared，照插件契约补上。'
    : `ftai.capabilities 按源码写了 ${report.capabilities.join('、')}，请核对：动态写法与依赖包里的用法认不出，要手补。`)
  if (report.patchPortingRequired) console.warn('cordis.patch.yml 里有内容（插入插件、改配置、disabled 等）：FtAi 不读这个文件，插入的插件不会加载，配置与停用也不生效。同一个包里再加载的插件写进 package.json 的 ftai.plugins（entry、config），入口是包内的路径；覆盖其他插件的行不提供。见移植指南。')
  if (report.jsSources === undefined) {
    console.log(`按对照表（${String(PORTING_ROWS)} 行）插了 ${String(report.todos)} 处 TODO(ftai-sdk-2)，照移植指南逐个处理后再构建`)
  } else {
    // 手写 JS 的插件：没有改代码，「0 处 TODO」会让人以为已经迁完
    console.warn('src/ 下没有 TS 源码，只改了 package.json，代码没有改写：照移植指南的对照表逐项手改（同步读取变成 Promise 的地方要自己加 await）。')
    for (const { file, references } of report.jsSources) console.warn(`  ${file}：引用 0.12 的包 ${String(references)} 处`)
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
