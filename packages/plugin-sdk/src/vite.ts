/**
 * 插件前端的 Vite 构建预设。
 *
 * 产物契约（页面的启动壳 `packages/client/shell` 的模块系统）：`lib/client.js` 是一段 CJS 代码，外面包一层
 * `window.__ModuleLoader__.load({ id, factory })`。宿主按启动图把它下发给页面，页面的模块系统登记 factory，首次用到时才执行；
 * factory 得到的 `require` 只能解析启动壳共享的模块（上游 `cordis`）、启动图里登记的包与这些包另外登记的模块名，
 * 其余依赖必须打进产物。
 *
 * 另外还做这几件事：
 * - 使用自动 JSX 编译，React/ReactDOM 五个模块由同一共享行提供；
 * - 拒绝 Vue 组件与迁移期 SDK 入口；
 * - 把 `@ftai/plugin-sdk/app`（应用公开给插件的组件与接口，见 `app.ts`）与一方插件专用的 `@ftai/plugin-sdk-internal/app`
 *   改写为请求 `@ftai/client-app` 行；
 * - 把样式收进 factory，在执行时注入带 `data-plugin` 标记的 `<style>`，插件卸载时由模块系统一并移除；
 * - 在 `lib/client.packages.json` 记下打进产物的第三方包，许可声明据此列出插件前端随包分发的代码。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ConfigEnv, Plugin, UserConfig } from 'vite'

/**
 * 启动壳共享的模块（packages/client/shell/src/main.ts 的 `PLATFORM_MODULES`）：插件与应用共用的那一份 Cordis，
 * 所有客户端产物隐式引用，不需要在 `external` 中声明。打进产物就是第二份 Cordis，注册会落到错误的作用域。
 */
const PLATFORM_MODULES: ReadonlySet<string> = new Set(['cordis'])

/**
 * 可以打进产物的 FtAi 包：不是插件、没有运行时身份的纯库（不靠单例、Symbol 或 instanceof），
 * 应用与插件各自打进一份。它们不是启动图里的包行，声明成 external 反而在运行时取不到。
 */
const FTAI_INLINE_SAFE = /^@ftai\/market-data$/

/**
 * 只有应用自己打进产物的 FtAi 包：设计系统的组件由应用经公开接口交给插件，
 * 插件从 `@ftai/plugin-sdk/app` 取用同一份实现，不另打一份。
 */
const APP_INLINE = /^@ftai\/design-system$/

/** 产物末尾的 sourcemap 引用：浏览器只认文件末尾的这一行。 */
const SOURCE_MAP_TRAILER = /(?:\r?\n)?\/\/# sourceMappingURL=[^\r\n]*(?:\r?\n)?$/

/**
 * 一行提供多个模块名的共享运行时：模块名 → 提供它的行。引用这些名字的包要在 `ftai.client.external` 声明那一行，
 * 产物里留作 `require(模块名)`，由模块系统解析到那一行导出的 `modules[模块名]`；提供方在 `ftai.client.modules`
 * 列出同一组名字，构建时核对两边一致。React 的五个模块名由 `@ftai/client-react` 这一行提供。
 */
export const REACT_ROW = '@ftai/client-react'
export const SHARED_MODULES: ReadonlyMap<string, string> = new Map([
  ...['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client']
    .map(name => [name, REACT_ROW] as const),
])

/**
 * 应用给插件的接口：插件引用声明，运行时由应用这一行给出实现。公开的一份在本 SDK，一方插件专用的一份在仓库里
 * 不发布的 `@ftai/plugin-sdk-internal`，两者是同一行的不同声明。
 */
const APP_APIS: ReadonlySet<string> = new Set(['@ftai/plugin-sdk/app', '@ftai/plugin-sdk-internal/app'])
const APP_ROW = '@ftai/client-app'

/** Vue 提供方已撤下；显式 external 也不能让旧运行时绕过构建期移植提示。 */
const RETIRED_VUE = /^(?:vue(?:\/|$)|@vue\/(?:runtime-core|runtime-dom|reactivity)(?:\/|$))/

interface ClientDeclaration {
  readonly entry?: string
  readonly external?: readonly string[]
  /** 这一行另外提供的模块名（见 {@link SHARED_MODULES}）。 */
  readonly modules?: readonly string[]
}

interface ClientPackageJson {
  readonly name: string
  readonly ftai?: { readonly client?: ClientDeclaration }
}

/** 本预设的产物，`ftai.client.entry` 要指向它。 */
const CLIENT_ENTRY = './lib/client.js'

/**
 * 插件前端的声明：`ftai.client`（`entry`、`external`，以及提供共享运行时的行的 `modules`；由 Rust 宿主组合，
 * 见 docs/plugins/index.md）。
 * @param shared - 共享运行时的模块名表，缺省为 {@link SHARED_MODULES}。
 * @returns 声明的外部行，与这一行另外提供的模块名。
 */
export function clientDeclaration(
  pkg: ClientPackageJson,
  shared: ReadonlyMap<string, string> = SHARED_MODULES,
): { external: readonly string[]; modules: readonly string[] } {
  const client = pkg.ftai?.client
  if (client === undefined) throw new Error(`${pkg.name} 的 package.json 没有 ftai.client（插件前端的声明）`)
  if (client.entry !== CLIENT_ENTRY) throw new Error(`${pkg.name} 的 ftai.client.entry 要写构建预设的产物 "${CLIENT_ENTRY}"`)
  const modules = client.modules ?? []
  // 引用方按 SDK 的表改写、提供方按自己的声明登记，两边对不上时引用者在页面上才取不到，所以构建时就核对
  const expected = [...shared].filter(([, row]) => row === pkg.name).map(([name]) => name)
  const missing = expected.filter(name => !modules.includes(name))
  const unknown = modules.filter(name => shared.get(name) !== pkg.name)
  if (missing.length > 0 || unknown.length > 0) {
    throw new Error(`${pkg.name} 的 ftai.client.modules 与 SDK 登记的共享模块不一致：缺 [${missing.join(', ')}]，多 [${unknown.join(', ')}]`)
  }
  return { external: client.external ?? [], modules }
}

/**
 * 动态导入外部行时的中转模块前缀。factory 只能经 `require` 获得外部行，产物里留下的 `import('…')`
 * 会被浏览器当作 ES 模块说明符解析而失败；所以把它改为导入一个内部中转模块，由中转模块静态导入外部行
 * （编译为 `require`），动态导入本身随单文件产物内联。
 */
const DYNAMIC_EXTERNAL_PREFIX = '\0ftai-dynamic-external:'

/**
 * 一个说明符在 `id` 的产物里怎么处理（外部依赖与纯净性检查）：
 * - 共享模块表与本包声明的行留作 `require`，应用的接口改写为请求对应的行；
 * - 共享运行时的模块名（{@link SHARED_MODULES}）留作 `require(模块名)`，要求声明了提供它的行；提供方自己照常打包；
 * - `FTAI_INLINE_SAFE` 列出的 FtAi 纯库与其余第三方包照常打进产物（返回 null）；
 * - Vue 已退役；其余未声明的 `@ftai/` 与 React 子路径的值引用一律抛错：打进产物会多出一份运行时实例，留作 `require` 又没有声明，
 *   页面上 factory 执行时才会抛错。仅类型引用在编译时已被擦除，不受影响。
 * @returns 留作 `require` 的说明符；照常打包时为 null。
 */
export function externalOf(
  id: string,
  source: string,
  requested: ReadonlySet<string>,
  shared: ReadonlyMap<string, string> = SHARED_MODULES,
): string | null {
  const field = 'ftai.client'
  if (RETIRED_VUE.test(source) || source.endsWith('.vue')) {
    throw new Error(`${id} 引用了 ${source}：Vue 界面已不受支持，请按移植指南改写为 React 并使用 @ftai/plugin-sdk/app`)
  }
  if (['@ftai/plugin-sdk/react', '@ftai/plugin-sdk/react-features', '@ftai/plugin-sdk-internal/react'].includes(source)) {
    throw new Error('迁移入口已退役，请改用 @ftai/plugin-sdk/app、features 或内部 SDK 的 app 具名导出')
  }
  if (APP_APIS.has(source)) {
    if (!requested.has(APP_ROW)) throw new Error(`${id} 引用了 ${source}，但 package.json 的 ${field}.external 没有声明 "${APP_ROW}"`)
    return APP_ROW
  }
  const row = shared.get(source)
  if (row !== undefined) {
    if (row === id) return null
    if (!requested.has(row)) throw new Error(`${id} 引用了 ${source}，但 package.json 的 ${field}.external 没有声明提供它的 "${row}"`)
    return source
  }
  if (PLATFORM_MODULES.has(source) || requested.has(source)) return source
  if (FTAI_INLINE_SAFE.test(source)) return null
  if (APP_INLINE.test(source)) {
    if (id === APP_ROW) return null
    throw new Error(`${id} 引用了 "${source}"：插件请从 @ftai/plugin-sdk/app 使用设计系统的组件`)
  }
  // 未登记的 React 子路径不能悄悄内联第二份运行时。提供方只允许打包已登记模块及其内部依赖。
  if (source.startsWith('@deepseek-ai/') || source.startsWith('@ftai/') || /^(?:react|react-dom)(?:\/|$)/.test(source)) {
    throw new Error(`${id} 引用了 "${source}"：它不是应用共享的模块，也没有在 ${field}.external 中声明`)
  }
  return null
}

function externalsPlugin(id: string, requested: ReadonlySet<string>): Plugin {
  return {
    name: 'ftai-client-externals',
    enforce: 'pre',
    resolveId(source, importer, options) {
      if (importer === undefined) return null
      let external: string | null
      try {
        external = externalOf(id, source, requested)
      } catch (error) {
        this.error(error instanceof Error ? error.message : String(error))
      }
      if (external === null) return null
      if (options.kind === 'dynamic-import') return DYNAMIC_EXTERNAL_PREFIX + external
      return { id: external, external: true }
    },
    load(moduleId) {
      if (!moduleId.startsWith(DYNAMIC_EXTERNAL_PREFIX)) return null
      const target = JSON.stringify(moduleId.slice(DYNAMIC_EXTERNAL_PREFIX.length))
      return `export * from ${target}\nexport { default } from ${target}\n`
    },
  }
}

/** 打进产物的第三方包清单，与 `client.js` 同在 `lib/`；许可声明的生成脚本读它（scripts/build/generate-license-notices.mjs）。 */
const PACKAGES_FILE = 'client.packages.json'

/**
 * 产物里的模块属于哪些第三方包：按模块路径里最后一段 `node_modules/<包>` 找到包目录，取它 package.json 的名称与版本。
 * 不在 node_modules 下的（本包与 workspace 里的源码、虚拟模块）不算。按 名称@版本 去重排序，内容不变时文件不变。
 */
export function bundledPackages(moduleIds: readonly string[]): { name: string; version: string }[] {
  const roots = new Set<string>()
  for (const id of moduleIds) {
    const path = id.replaceAll('\\', '/')
    const at = path.lastIndexOf('/node_modules/')
    if (path.startsWith('\0') || at < 0) continue
    const rest = path.slice(at + '/node_modules/'.length).split('/')
    const depth = rest[0]?.startsWith('@') === true ? 2 : 1
    if (rest.length <= depth) continue
    roots.add(path.slice(0, at + '/node_modules/'.length) + rest.slice(0, depth).join('/'))
  }
  const packages = new Map<string, { name: string; version: string }>()
  for (const dir of roots) {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string; version: string }
    packages.set(`${manifest.name}@${manifest.version}`, { name: manifest.name, version: manifest.version })
  }
  return [...packages.entries()].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([, value]) => value)
}

/** 生成在 factory 执行时注入样式的代码；标记 `data-plugin` 让模块系统在插件卸载或热替换时移除它。 */
function styleInjection(id: string, css: string): string {
  if (css.length === 0) return ''
  return [
    'if (typeof document !== "undefined") {',
    '  const style = document.createElement("style");',
    `  style.setAttribute("data-plugin", ${JSON.stringify(id)});`,
    `  style.setAttribute("data-plugin-css", ${JSON.stringify(id)});`,
    `  style.textContent = ${JSON.stringify(css)};`,
    '  document.head.append(style);',
    '}',
  ].join('\n')
}

/**
 * 把入口产物包成启动壳模块系统的 factory，并把 Vite 抽出的样式文件并回 factory。
 * 包装放在 generateBundle 里做，而不是用 banner/footer：样式资源要到这一步才齐全，
 * 而且注入代码必须位于 factory 内部，随 factory 执行、随插件卸载。
 * 前缀单独占一行，sourcemap 的映射整体下移一行即可保持准确（正式构建压缩后正文第一行很长，
 * 前缀若与它同行，这一行上的列号全部错位，Sentry 还原的堆栈就不对）。
 */
function factoryPlugin(id: string, modules: readonly string[]): Plugin {
  return {
    name: 'ftai-client-factory',
    enforce: 'post',
    generateBundle(_options, bundle) {
      let css = ''
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== 'asset' || !fileName.endsWith('.css')) continue
        css += typeof output.source === 'string' ? output.source : new TextDecoder().decode(output.source)
        delete bundle[fileName]
      }
      const chunks = Object.values(bundle).filter(output => output.type === 'chunk')
      const entry = chunks.find(chunk => chunk.isEntry)
      if (entry === undefined || chunks.length !== 1) {
        this.error(`${id} 的客户端产物必须是单个 client.js（实际 ${String(chunks.length)} 个 chunk）`)
      }
      // sourcemap 引用必须留在文件末尾，浏览器只认这一行
      const trailer = SOURCE_MAP_TRAILER.exec(entry.code)?.[0] ?? ''
      const body = entry.code.slice(0, entry.code.length - trailer.length)
      const provided = modules.length > 0 ? ` modules: ${JSON.stringify(modules)},` : ''
      const prefix = `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)},${provided} factory: (require) => { var module = { exports: {} }; var exports = module.exports; `
      entry.code = `${prefix}\n${body}\n${styleInjection(id, css)}\nreturn module.exports; } });\n${trailer.trim()}\n`
      this.emitFile({ type: 'asset', fileName: PACKAGES_FILE, source: `${JSON.stringify(bundledPackages(entry.moduleIds), null, 2)}\n` })
      // 映射按行以 `;` 分隔，开头补一个空行即与正文下移一行对应。
      // 到这一步 sourcemap 已经作为独立的资源在 bundle 里，改它的内容才会写进 client.js.map
      const map = bundle[`${entry.fileName}.map`]
      if (map?.type === 'asset') {
        const source = typeof map.source === 'string' ? map.source : new TextDecoder().decode(map.source)
        const parsed = JSON.parse(source) as { mappings: string }
        parsed.mappings = `;${parsed.mappings}`
        map.source = JSON.stringify(parsed)
      }
    },
  }
}

/**
 * 生成客户端包的 Vite 配置。入口固定为 `src/client/index.ts`，产物为 `lib/client.js`，
 * 与插件后端（tsc 产出的 `lib/index.js`）共用 `lib/`，所以不清空输出目录。
 * `--mode development` 构建开发版运行时与组件，配合 `--watch` 由页面的启动壳热替换整个插件。
 * @param packageDir - 客户端包的根目录（含 package.json）。
 * @returns Vite 配置函数。
 */
export function defineClientConfig(packageDir: string): (env: ConfigEnv) => UserConfig {
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as ClientPackageJson
  const { external, modules } = clientDeclaration(pkg)
  const requested = new Set(external)
  return ({ mode }) => {
    const development = mode === 'development'
    return {
      root: packageDir,
      configFile: false,
      publicDir: false,
      plugins: [externalsPlugin(pkg.name, requested), factoryPlugin(pkg.name, modules)],
      // 正式客户端使用自动 JSX 入口，由共享运行时提供；保持 React 18。
      oxc: { jsx: { runtime: 'automatic', development: false, importSource: 'react' } },
      // 库模式不会替换 process.env，运行时与各依赖靠它选择开发版或生产版
      define: { 'process.env.NODE_ENV': JSON.stringify(development ? 'development' : 'production') },
      build: {
        outDir: 'lib',
        emptyOutDir: false,
        target: 'es2024',
        sourcemap: true,
        minify: !development,
        reportCompressedSize: false,
        lib: {
          entry: join(packageDir, 'src/client/index.ts'),
          formats: ['cjs'],
          fileName: () => 'client.js',
        },
        rolldownOptions: {
          // 页面的模块系统不支持同包的异步 chunk 之外的拆分，先全部内联成单文件。
          // 导出一律按命名导出处理：Cordis Loader 自己读 `exports.default ?? exports`。
          output: { codeSplitting: false, exports: 'named' },
        },
      },
    }
  }
}
