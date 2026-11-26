#!/usr/bin/env node
/**
 * `ftai-create-plugin <目录> --name <包名> [--id <插件 id>] [--framework react] [--sdk <版本范围>]`。
 * 默认生成包含工具、remote 与 React 设置页的双半模板。
 */
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createPlugin } from './create.ts'

const USAGE = '用法：ftai-create-plugin <目录> --name <包名> [--id <插件 id>] [--framework vue|react] [--sdk <@ftai/plugin-sdk 版本范围>]'

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      id: { type: 'string' },
      sdk: { type: 'string' },
      framework: { type: 'string' },
    },
  })
  const [dir] = positionals
  if (dir === undefined || values.name === undefined || positionals.length > 1) throw new Error(USAGE)
  const targetDir = resolve(dir)
  if (values.framework !== undefined && values.framework !== 'vue' && values.framework !== 'react') throw new Error('不支持的界面框架')
  const created = createPlugin({
    targetDir,
    packageName: values.name,
    ...(values.framework === undefined ? {} : { framework: values.framework }),
    ...(values.id === undefined ? {} : { id: values.id }),
    ...(values.sdk === undefined ? {} : { sdkVersion: values.sdk }),
  })
  console.log(`已生成插件 ${values.name}（id：${created.id}）：${targetDir}`)
  console.log('下一步：在该目录运行 pnpm install 与 pnpm build；开发说明见其中的 DEVELOPMENT.md。')
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
