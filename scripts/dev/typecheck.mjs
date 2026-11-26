#!/usr/bin/env node
/**
 * 三个 TS 程序的类型检查，外加进程边界校验：
 * - renderer（tsc，tsconfig.json，即 packages/client/app/src/client/）不得引入 apps/electron/
 * - electron（tsc，apps/electron/tsconfig.json）不得引入渲染进程源码
 * - shared（tsc，packages/shared/tsconfig.json）不得引入渲染进程与主进程源码
 * 两个进程之间共用的类型与纯逻辑只能放在 packages/shared/。
 *
 * 边界按编译器给出的程序文件清单判定：别名与相对路径都可能越界，只有最终进入程序的文件清单是准的。
 *
 * 渲染进程经 remote 调用一方插件，remote 的类型由生成器从插件源码生成、不入库，所以检查前先生成：编译 SDK（生成命令在 SDK 里），
 * 再对声明了 `./remote` 的一方插件逐个运行 `ftai-plugin-remote`（`lib/remote.d.ts`）。它的声明引用插件后端的编译产物，所以先编插件后端。
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { classifyCompilerOutput } from "./typecheck-output.mjs";

const rootDir = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const require = createRequire(import.meta.url);

const RENDERER = "packages/client/app/src/client/";
const ELECTRON = "apps/electron/";

const PROGRAMS = [
  { name: "renderer", bin: require.resolve("typescript/bin/tsc"), project: "tsconfig.json", forbidden: [ELECTRON] },
  { name: "electron", bin: require.resolve("typescript/bin/tsc"), project: "apps/electron/tsconfig.json", forbidden: [RENDERER] },
  { name: "shared", bin: require.resolve("typescript/bin/tsc"), project: "packages/shared/tsconfig.json", forbidden: [RENDERER, ELECTRON] },
];

function check(program) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [program.bin, "-p", program.project, "--noEmit", "--listFiles", "--pretty", "false"], { cwd: rootDir });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => {
      const { diagnostics, violations } = classifyCompilerOutput(output, rootDir, program.forbidden);
      done({ program, failed: code !== 0, diagnostics, violations });
    });
  });
}

function generateRemoteTypes() {
  const tsc = require.resolve("typescript/bin/tsc");
  // SDK 的 ./host 转出插件后端的接口 @ftai/plugin-host-api，先编出它的声明
  execFileSync(process.execPath, [tsc, "-p", "packages/plugin-host-api/tsconfig.json"], { cwd: rootDir, stdio: "inherit" });
  execFileSync(process.execPath, [tsc, "-p", "packages/plugin-sdk/tsconfig.json"], { cwd: rootDir, stdio: "inherit" });
  // 一方插件的后端用内部 SDK 的类型
  execFileSync(process.execPath, [tsc, "-p", "packages/plugin-sdk-internal/tsconfig.json"], { cwd: rootDir, stdio: "inherit" });
  const remote = join(rootDir, "packages/plugin-sdk/lib/remote-cli.js");
  const pluginsDir = join(rootDir, "packages/plugins");
  for (const id of readdirSync(pluginsDir)) {
    const dir = join(pluginsDir, id);
    // 没有 package.json 的目录（如删掉的插件留下的忽略产物）不是插件
    if (!existsSync(join(dir, "package.json"))) continue;
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (manifest.exports?.["./remote"] === undefined) continue;
    execFileSync(process.execPath, [tsc, "-p", join(dir, "tsconfig.json")], { cwd: rootDir, stdio: "inherit" });
    execFileSync(process.execPath, [remote, dir], { cwd: rootDir, stdio: "inherit" });
  }
}

generateRemoteTypes();
const results = await Promise.all(PROGRAMS.map(check));
let failed = false;
for (const { program, failed: compileFailed, diagnostics, violations } of results) {
  if (!compileFailed && violations.length === 0) {
    console.log(`✓ ${program.name}`);
    continue;
  }
  failed = true;
  console.error(`✗ ${program.name}（${program.project}）`);
  for (const line of diagnostics) console.error(`  ${line}`);
  if (violations.length > 0) {
    console.error(`  越过进程边界引入了 ${program.forbidden.join("、")} 下的文件（共用代码请移到 packages/shared/；用 --explainFiles 可查引用链）：`);
    for (const file of violations) console.error(`    ${file}`);
  }
}
process.exit(failed ? 1 : 0);
