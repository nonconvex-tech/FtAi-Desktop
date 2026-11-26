/**
 * 复制 SDK 自带的正式 React 双半 `template/`，替换包名、插件 id 与派生标识。
 *
 * 模板本身是仓库里的工作区包，随 SDK 一起构建，所以生成的插件可以直接用当前的 SDK 与挂载点类型构建。
 * 模板里由插件派生的标识只有五种写法，这里逐一整体替换（包名含插件 id，先换包名）：
 * - 包名 `@ftai-example/hello-plugin`；
 * - 插件 id `hello-plugin`（功能 id、Markdown 代码块语言名 `hello-plugin-card` 的前缀）；
 * - 工具名前缀 `hello_plugin`（工具名只用下划线）；
 * - 服务名与 remote 命名空间 `helloPlugin`（驼峰），以及插件类名 `HelloPlugin`。
 */
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const TEMPLATE_DIR = fileURLToPath(new URL('../template', import.meta.url))
const TEMPLATE_PACKAGE = '@ftai-example/hello-plugin'
const TEMPLATE_ID = 'hello-plugin'
const TEMPLATE_TOOL_PREFIX = 'hello_plugin'
const TEMPLATE_SERVICE = 'helloPlugin'
const TEMPLATE_CLASS = 'HelloPlugin'
/** 构建产物与依赖目录不属于模板。 */
const SKIPPED = new Set(['node_modules', 'lib'])

/** npm 包名，可带作用域；只允许小写，与 npm 的新包名规则一致。 */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
/** 插件 id：会出现在 `feature:<id>`、代码块语言名与工具名里，只用小写字母、数字与连字符。 */
const PLUGIN_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

export interface CreatePluginOptions {
  /** 仅生成 React；保留选项用于显式拒绝旧 Vue 目标。 */
  readonly framework?: 'vue' | 'react'
  /** 新插件的目录；不存在或为空。 */
  readonly targetDir: string
  /** 新插件的包名，如 `@acme/weather`。 */
  readonly packageName: string
  /** 插件 id，缺省取包名去掉作用域的部分。 */
  readonly id?: string
  /** 写进新插件 devDependencies 的 `@ftai/plugin-sdk` 版本范围，缺省为当前 SDK 版本的 `^` 范围。 */
  readonly sdkVersion?: string
}

export interface CreatedPlugin {
  readonly id: string
  /** 生成的文件，相对新插件目录。 */
  readonly files: readonly string[]
}

/**
 * 生成插件。参数不合法或目标目录非空时抛错，不写任何文件。
 * @param options - 生成选项。
 * @returns 插件 id 与生成的文件。
 */
export function createPlugin(options: CreatePluginOptions): CreatedPlugin {
  const { targetDir, packageName } = options
  if (options.framework !== undefined && options.framework !== 'vue' && options.framework !== 'react') throw new Error('不支持的界面框架')
  if (options.framework === 'vue') throw new Error('Vue 模板已退役，请按移植指南改写为 React；生成新插件时使用默认模板或 --framework react')
  const templateDir = TEMPLATE_DIR
  const templatePackage = TEMPLATE_PACKAGE
  if (!PACKAGE_NAME.test(packageName)) throw new Error(`包名不合法：${packageName}`)
  const id = options.id ?? packageName.replace(/^@[^/]+\//, '')
  if (!PLUGIN_ID.test(id)) throw new Error(`插件 id 不合法：${id}（只用小写字母、数字与单个连字符，以字母开头）`)
  if (existsSync(targetDir) && readdirSync(targetDir).length > 0) throw new Error(`目标目录不为空：${targetDir}`)

  cpSync(templateDir, targetDir, {
    recursive: true,
    filter: source => !SKIPPED.has(relative(templateDir, source).split(/[\\/]/)[0] ?? ''),
  })
  const files = listFiles(targetDir)
  const service = id.replace(/-([a-z0-9])/g, (_, char: string) => char.toUpperCase())
  for (const file of files) {
    const path = join(targetDir, file)
    const text = readFileSync(path, 'utf8')
    const replaced = text
      .replaceAll(templatePackage, packageName)
      .replaceAll(TEMPLATE_TOOL_PREFIX, id.replaceAll('-', '_'))
      .replaceAll(TEMPLATE_ID, id)
      .replaceAll(TEMPLATE_SERVICE, service)
      .replaceAll(TEMPLATE_CLASS, service.charAt(0).toUpperCase() + service.slice(1))
    if (replaced !== text) writeFileSync(path, replaced)
  }
  rewriteManifest(join(targetDir, 'package.json'), options.sdkVersion ?? `^${sdkPackageVersion()}`)
  return { id, files }
}

/**
 * 模板在仓库里是私有的工作区包，生成的插件要能发布：去掉 `private`，工作区依赖换成实际的版本范围。
 * 插件要求的契约版本写成当前 SDK 版本的 `^` 范围（契约版本就是 SDK 的版本），与 `--sdk` 指向哪份 SDK 无关。
 * @param path - 新插件的 package.json。
 * @param sdkVersion - `@ftai/plugin-sdk` 的版本范围。
 */
function rewriteManifest(path: string, sdkVersion: string): void {
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> & {
    devDependencies?: Record<string, string>
  }
  delete manifest.private
  // 契约范围取当前 SDK 的版本；其余字段（插件后端的入口 `host`）照模板
  manifest.ftai = { ...(manifest.ftai as object | undefined), contract: `^${sdkPackageVersion()}` }
  for (const [name, range] of Object.entries(manifest.devDependencies ?? {})) {
    if (!range.startsWith('workspace:')) continue
    if (name !== '@ftai/plugin-sdk') throw new Error(`模板引用了未知的工作区包：${name}`)
    manifest.devDependencies![name] = sdkVersion
  }
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
}

function sdkPackageVersion(): string {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  return manifest.version
}

function listFiles(dir: string, prefix = ''): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap(entry => {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    return entry.isDirectory() ? listFiles(dir, path) : [path]
  })
}
