/**
 * 在客户端预设之上补齐现有渲染进程的构建配置：Tailwind（连同一方插件界面一半的类名）、`@` 与 `@shared` 别名、构建期常量、
 * 内联 pdf.js 的资源，以及正式构建专有的处理（Sentry 符号上传、排除开发工作台样式、KaTeX 只留 woff2）。
 * 源码在 src/client/，即整个渲染进程。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { sentryVitePlugin } from '@sentry/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import { defineClientConfig } from '@ftai/plugin-sdk/vite'
import { mergeConfig, normalizePath, type ConfigEnv, type Plugin, type UserConfig } from 'vite'
import { firstPartyPluginDirs } from '../../../scripts/lib/plugin-runtime.mjs'
import { loadBundledReleaseNotes } from '../../../scripts/lib/changelog.mjs'

const repoRoot = join(import.meta.dirname, '..', '..', '..')
const require = createRequire(import.meta.url)
/**
 * 应用版本：界面上显示的版本、渲染进程 Sentry 的 release 与插件拿到的 appInfo.version 都用它。下游发行版的主进程、宿主与安装包
 * 取它自己的版本，它的构建入口经 FTAI_APP_VERSION 传进来，让渲染进程与它们一致；没给时用本仓库的版本。
 */
const version = process.env.FTAI_APP_VERSION?.trim()
  || (require(join(repoRoot, 'package.json')) as { version: string }).version
/**
 * 当前版本固化的更新说明：构建期从 CHANGELOG.md 抽取当前版本的双语与内部说明并打进渲染包，
 * 让「更新后查看本版更新说明」不依赖旧版本缓存或联网。下游发行版经 FTAI_APP_CHANGELOG_PATH 指定自己的 CHANGELOG.md。
 */
const changelogPath = process.env.FTAI_APP_CHANGELOG_PATH?.trim() || join(repoRoot, 'CHANGELOG.md')
const bundledReleaseNotes = loadBundledReleaseNotes(changelogPath, version)
const preset = defineClientConfig(import.meta.dirname)

const PDFJS_ASSETS = 'virtual:pdfjs-assets'

/**
 * pdf.js 的 worker 源码与它按需要的数据：CMap（中日韩字体的编码表）、标准字体、图像解码器的 wasm。
 * 客户端产物是单个 client.js，没有能给 Worker 与 fetch 解析的同源文件 URL，所以整体内联：worker 是源码文本，
 * 数据是 base64，打开 PDF 时才解码（0.12 的文档预览也这样做）。只带渲染要用的：PDF 脚本引擎 quickjs 与
 * 不支持 wasm 时的 JS 退路不带。与运行时的 pdf.js 出自同一个包，版本不会错开（错开时 pdf.js 自己会拒绝）。
 */
function pdfjsAssets(): Plugin {
  const resolved = `\0${PDFJS_ASSETS}`
  const root = dirname(require.resolve('pdfjs-dist/package.json'))
  const encode = (directory: string, accept: (name: string) => boolean): Record<string, string> => Object.fromEntries(
    readdirSync(join(root, directory)).filter(accept).sort()
      .map(name => [name, readFileSync(join(root, directory, name)).toString('base64')]),
  )
  return {
    name: 'ftai-pdfjs-assets',
    resolveId(source) {
      return source === PDFJS_ASSETS ? resolved : null
    },
    load(id) {
      if (id !== resolved) return null
      const binaryData = {
        cMapUrl: encode('cmaps', name => name.endsWith('.bcmap')),
        standardFontDataUrl: encode('standard_fonts', name => /\.(?:pfb|ttf)$/.test(name)),
        wasmUrl: encode('wasm', name => name.endsWith('.wasm') && !name.startsWith('quickjs')),
      }
      const workerSource = readFileSync(join(root, 'build', 'pdf.worker.min.mjs'), 'utf8')
      return `export const workerSource = ${JSON.stringify(workerSource)};\nexport const binaryData = ${JSON.stringify(binaryData)};\n`
    },
  }
}

/**
 * 一方插件的界面一半与应用一起发布，类名由应用的样式表一并生成，插件不自带 Tailwind。要扫描的插件取自 TS 插件运行时
 * 的依赖（scripts/lib/plugin-runtime.mjs），下游发行版换了运行时、一方插件不在本仓库时也照样扫到。这里在 Tailwind 处理样式表之前
 * 给它补上每个插件的 `@source`；第三方插件不在其中，按插件契约用 scoped 样式加设计 token。
 */
function firstPartyPluginStyles(): Plugin {
  const stylesheet = normalizePath(join(import.meta.dirname, 'src', 'client', 'styles', 'index.css'))
  const sources = firstPartyPluginDirs()
    .map(dir => join(dir, 'src', 'client'))
    .filter(dir => existsSync(dir))
    .map(dir => `@source "${normalizePath(dir)}/**/*.{ts,tsx}";`)
    .join('\n')
  return {
    name: 'ftai-first-party-plugin-styles',
    enforce: 'pre',
    transform(code, id) {
      return normalizePath(id.split('?')[0]!) === stylesheet ? `${code}\n${sources}\n` : null
    },
  }
}

/** KaTeX 字体同时给了 woff2、woff、ttf；库模式把资源全部内联进 client.js，Electron 只用得到 woff2。 */
const KATEX_FALLBACK_FONTS = /,url\(fonts\/[^)]+\.woff\) format\("woff"\),url\(fonts\/[^)]+\.ttf\) format\("truetype"\)/g

function katexWoff2Only(): Plugin {
  return {
    name: 'katex-woff2-only',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('/katex/dist/katex.min.css')) return null
      const trimmed = code.replace(KATEX_FALLBACK_FONTS, '')
      // KaTeX 改了写法时宁可构建失败，也不悄悄把三种字体都带上
      if (trimmed === code) this.error('katex.min.css 的 @font-face 写法变了，更新 KATEX_FALLBACK_FONTS')
      return trimmed
    },
  }
}

export default (env: ConfigEnv): UserConfig => {
  const production = env.mode !== 'development'
  return mergeConfig(preset(env), {
    plugins: [
      // 必须排在 tailwindcss() 前面：两者都是 pre，同档按数组顺序执行
      firstPartyPluginStyles(),
      tailwindcss(),
      pdfjsAssets(),
      ...(production ? [katexWoff2Only()] : []),
      // 没有 token 或 org 时（本地/开源构建）不装插件，构建照常进行，只是不上传符号
      ...(production && process.env.SENTRY_AUTH_TOKEN && process.env.SENTRY_ORG
        ? [sentryVitePlugin({
            org: process.env.SENTRY_ORG,
            project: 'ftai-desktop-renderer',
            authToken: process.env.SENTRY_AUTH_TOKEN,
            release: { name: `ftai-desktop@${version}` },
          })]
        : []),
    ],
    resolve: {
      alias: {
        '@': join(import.meta.dirname, 'src', 'client'),
        '@shared': join(repoRoot, 'packages', 'shared'),
      },
    },
    define: {
      __APP_VERSION__: JSON.stringify(version),
      __APP_RELEASE_NOTES__: JSON.stringify(bundledReleaseNotes),
    },
    build: {
      // 依赖里的 "use client" 只对 RSC 有意义，CJS factory 产物不需要保留；Rolldown 逐条告警，每次构建多出两百行噪音
      rolldownOptions: { checks: { moduleLevelDirective: false } },
    },
  })
}
