#!/usr/bin/env node
import { existsSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
// dependency-cruiser 18 的 glob 展开先递归列举整个插件目录，连 native/target 和 node_modules
// 都会枚举；大型开发目录会在真正检查前耗尽堆。这里只展开原有的一级 */src，不改变任何规则。
// 不借用 shell glob，保证 Windows 与 macOS/Linux 传入相同的源码目录集合。
const plugins = readdirSync(join(root, 'packages/plugins'), { withFileTypes: true })
  .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && existsSync(join(root, 'packages/plugins', entry.name, 'src')))
  .map(entry => `packages/plugins/${entry.name}/src`).sort()
const sources = [
  'apps/electron', 'packages/shared', 'packages/client/app/src', 'packages/client/react/src',
  ...plugins, 'packages/plugin-sdk/src', 'packages/plugin-sdk-internal/src', 'packages/plugin-host-api/src',
  'packages/plugin-sdk/template/src', 'packages/market-data/src',
]
const result = spawnSync(process.execPath, [
  join(root, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs'),
  ...sources, '--config', '.dependency-cruiser.cjs', ...process.argv.slice(2),
], { cwd: root, stdio: 'inherit' })
if (result.error) console.error('无法启动依赖检查：', result.error)
process.exitCode = result.status ?? 1
