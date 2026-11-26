#!/usr/bin/env node
/**
 * 对应用用到的工作区包执行一条 pnpm 命令。根目录的 `build` 与 `test` 都经这里选包：构建哪些就测哪些，
 * 测试引用的 lib/ 因此都有构建产物；不加载也不构建的包不测。
 *
 * 选的包：Rust 宿主的 TS 插件运行时的依赖闭包（随应用分发的一方插件与应用的两行都在里面）、页面启动壳，
 * 以及插件模板（随 SDK 构建，保证模板能用当前的 SDK 构建通过）。
 *
 * 用法：`node scripts/build/run-app-packages.mjs <pnpm 参数…>`，如 `run build`、`--if-present run test`。
 */

import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pluginRuntime } from "../lib/plugin-runtime.mjs";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "../..");

const PACKAGES = [`${pluginRuntime().name}...`, "@ftai/client-shell", "@ftai-example/hello-plugin"];

// Windows 上 pnpm 是 .cmd 脚本，只能经 shell 启动；参数是上面的包名与根目录脚本里的固定字面量
const result = spawnSync("pnpm", [...PACKAGES.flatMap((name) => ["--filter", name]), ...process.argv.slice(2)], {
  cwd: rootDir,
  stdio: "inherit",
  shell: process.platform === "win32",
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
