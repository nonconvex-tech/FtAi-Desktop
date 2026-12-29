#!/usr/bin/env node
/**
 * 生成打包用的宿主运行时目录 dist-host-runtime/，由 electron-builder 的 afterPack（scripts/package/after-pack.cjs）
 * 原样复制到应用的 Resources/host-runtime。前置：各包已构建（pnpm build）。
 *
 * - plugin-runtime/：Rust 宿主（docs/architecture.md）的 TS 插件进程运行时 @ftai/plugin-runtime，连同随应用分发的一方插件、应用与唯一 React 共享运行时
 *   （@ftai/client-react、@ftai/client-app），以及安装插件用的 pnpm。用 pnpm deploy 部署：版本全部取自仓库根目录的
 *   pnpm-lock.yaml，安装可复现，不另维护锁文件。workspace 包以副本注入（inject-workspace-packages），hoisted 布局让目录里除 .bin
 *   外没有符号链接，Windows 安装包也能原样带上。两项配置只在命令行上给，不改变 workspace 平时的开发布局。
 * - ui/：页面的静态文件，主进程直接提供给页面（scripts/lib/ui-bundle.mjs）。界面一半只在这里，plugin-runtime/ 里的那一份去掉。
 * - 原生模块的预编译包按平台选择，所以必须在目标平台上执行：Windows 包在 Windows 上打。
 * - 去掉 sourcemap：符号在构建时上传 Sentry，安装包不分发源码。
 * - 最后打印体积：依赖悄悄变大时能直接看出来。
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildUiBundle } from "../lib/ui-bundle.mjs";
import { pluginRuntime } from "../lib/plugin-runtime.mjs";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "../..");
const runtimePackage = pluginRuntime().name;
const outDir = join(rootDir, "dist-host-runtime");
const pluginRuntimeDir = join(outDir, "plugin-runtime");
const uiDir = join(outDir, "ui");

/** deploy 留下的安装描述与状态文件，运行时用不到；后两个带时间戳，留着会让两次部署的结果不一致。 */
const INSTALL_FILES = ["pnpm-lock.yaml", "pnpm-workspace.yaml", "node_modules/.modules.yaml", "node_modules/.pnpm-workspace-state-v1.json"];
const SOURCE_MAP = /\.(?:js|mjs|cjs|css|d\.ts)\.map$/;

rmSync(outDir, { recursive: true, force: true });

// Windows 上 pnpm 是 .cmd 脚本，只能经 shell 启动；参数都是固定字面量与本仓库内的路径
const result = spawnSync("pnpm", [
  "--filter", runtimePackage,
  "--config.inject-workspace-packages=true",
  "--config.node-linker=hoisted",
  "deploy", "--prod", "--frozen-lockfile", pluginRuntimeDir,
], { cwd: rootDir, stdio: "inherit", shell: process.platform === "win32" });
if (result.status !== 0) {
  console.error(`[host-runtime] 部署 ${runtimePackage} 失败`);
  process.exit(result.status ?? 1);
}
for (const file of INSTALL_FILES) rmSync(join(pluginRuntimeDir, file), { force: true });

// 界面一半由主进程提供，宿主与插件进程都不读：只留 package.json 里的声明，宿主据此知道哪些插件有界面
for (const { id } of buildUiBundle(uiDir)) {
  const packageDir = join(pluginRuntimeDir, "node_modules", id);
  for (const file of ["client.js", "client.js.map", "client.packages.json"]) rmSync(join(packageDir, "lib", file), { force: true });
}

let bytes = 0;
let maps = 0;
// 开发依赖中暂留旧回归夹具所需的 Vue；部署目录不能借 peer 注入或闭包变动把它们重新带进产品。
const retiredPackages = [];
const RETIRED_VUE = /^(?:@ftai\/client-vue|vue(?:-|$)|pinia$|reka-ui$|shadcn-vue$|@vue\/|@vueuse\/|@tabler\/icons-vue$|@tanstack\/vue-query$|@vitejs\/plugin-vue$)/;
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.isFile() && SOURCE_MAP.test(entry.name)) {
      rmSync(path);
      maps += 1;
    } else if (entry.isFile()) {
      bytes += statSync(path).size;
      if (entry.name === "package.json") {
        const { name } = JSON.parse(readFileSync(path, "utf8"));
        if (typeof name === "string" && RETIRED_VUE.test(name)) retiredPackages.push(`${name}: ${relative(outDir, path)}`);
      }
    }
  }
};
walk(outDir);
if (retiredPackages.length > 0) {
  console.error(`[host-runtime] 部署结果包含已退役的 Vue 包：\n${retiredPackages.sort().join("\n")}`);
  process.exit(1);
}

for (const entry of [
  join(pluginRuntimeDir, "lib", "main.js"),
  join(pluginRuntimeDir, "lib", "pnpm.js"),
  join(pluginRuntimeDir, "node_modules", "pnpm", "bin", "pnpm.mjs"),
  join(uiDir, "assets", "plugins.json"),
  join(uiDir, "assets", "shell.js"),
]) {
  if (!existsSync(entry)) {
    console.error(`[host-runtime] 部署结果里没有 ${relative(outDir, entry)}，先执行 pnpm build`);
    process.exit(1);
  }
}
console.log(`[host-runtime] ${relative(rootDir, outDir)} 就绪：${(bytes / 1024 / 1024).toFixed(0)} MB（已去掉 ${maps} 个 sourcemap）`);
