/** preload 与生命线页的 esbuild 选项，正式构建（scripts/build/build-electron.mjs）与开发版（scripts/dev/dev-electron.mjs）共用；发行版的构建脚本也用这一份，产物放到自己的 `dist-electron`。 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const electronDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../apps/electron");
// @shared 别名与编译选项以主进程 tsconfig 为准，和 scripts/dev/typecheck.mjs 检查的是同一份配置
const tsconfig = resolve(electronDir, "tsconfig.json");

/** 应用页面与生命线页各一份 preload。 */
export const preloadOptions = (outDir) => ({
  entryPoints: [resolve(electronDir, "preload/index.ts"), resolve(electronDir, "preload/lifeline.ts")],
  tsconfig,
  outdir: resolve(outDir, "preload"),
  outExtension: { ".js": ".cjs" },
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
  sourcemap: true,
});

/** 生命线页（apps/electron/lifeline）：不依赖应用的界面构建，随主进程一起产出。 */
export const lifelineOptions = (outDir) => ({
  entryPoints: ["page.ts", "page.css", "index.html"].map((name) => resolve(electronDir, "lifeline", name)),
  loader: { ".html": "copy" },
  tsconfig,
  outdir: resolve(outDir, "lifeline"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "chrome140",
  sourcemap: true,
});
