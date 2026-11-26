#!/usr/bin/env node
/**
 * `ftai-plugin-remote [包目录]`：SDK 2.0 的插件在构建脚本里、`tsc` 之后运行，生成 `lib/remote.*`。包目录默认为当前目录。
 */
import { resolve } from 'node:path'
import { generateRemote } from './remote.ts'

try {
  if (process.argv.length > 3) throw new Error('用法：ftai-plugin-remote [包目录]')
  console.log(`已生成 ${generateRemote(resolve(process.argv[2] ?? '.'))} 的 remote 产物`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
