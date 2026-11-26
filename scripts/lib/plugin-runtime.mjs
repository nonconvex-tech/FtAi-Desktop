/**
 * Rust 宿主的 TS 插件运行时，以及随它分发的一方插件。
 *
 * 一方插件就是运行时包的直接依赖里声明了插件契约（package.json 的 `ftai.contract`）的包：宿主按
 * `<运行时>/node_modules/<包名>` 加载它们，这份列表与实际分发的一致。应用样式表要扫描的界面一半、文案与风格守卫要检查的插件
 * 都从这里取，不按目录猜：装配其他发行版时，一方插件可以不在本仓库里。
 *
 * 运行时默认是本仓库的 packages/plugin-runtime。下游发行版用环境变量 FTAI_PLUGIN_RUNTIME_DIR 指向自己的运行时包目录，
 * 它的构建、开发与测试入口都要设这个变量。
 */

import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** @param {string} dir */
function readManifest(dir) {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
}

/**
 * 运行时包的目录与包名。
 * @returns {{ dir: string, name: string }}
 */
export function pluginRuntime() {
  const dir = resolve(process.env.FTAI_PLUGIN_RUNTIME_DIR?.trim() || join(ROOT, "packages/plugin-runtime"));
  return { dir, name: readManifest(dir).name };
}

/**
 * 随运行时分发的一方插件的包目录，经 pnpm 的 workspace 链接解析到源码所在位置，按包名排序。
 * 依赖没装时直接抛错：少扫一个插件不会有别的症状，只会让它的样式与检查悄悄失效。
 * @param {string} [runtimeDir] 默认 `pluginRuntime().dir`。
 * @returns {string[]}
 */
export function firstPartyPluginDirs(runtimeDir = pluginRuntime().dir) {
  return Object.keys(readManifest(runtimeDir).dependencies ?? {})
    .sort()
    .map((name) => realpathSync(join(runtimeDir, "node_modules", name)))
    .filter((dir) => readManifest(dir).ftai?.contract !== undefined);
}
