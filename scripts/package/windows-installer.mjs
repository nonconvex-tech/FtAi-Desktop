#!/usr/bin/env node

// 取目录里当前版本的 Windows 安装包，打印它的路径；没有就失败。
// build:windows、sign:windows 与 publish-windows.ps1 都经它取包：未签名与已签名目录在 runner 上跨流水线保留，
// 按通配收 exe 会把上一次构建留下的旧包当成这一版去签名、发布。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 安装包的文件名，与 electron-builder.yml 里 `nsis.artifactName` 的式样一致。 */
export function windowsInstallerName({ productName, version }) {
  return `${productName} Setup ${version}.exe`;
}

export function findWindowsInstaller(dir, app) {
  const name = windowsInstallerName(app);
  const path = join(dir, name);
  if (existsSync(path)) return path;
  const others = existsSync(dir) ? readdirSync(dir).filter((file) => file.toLowerCase().endsWith(".exe")) : [];
  throw new Error(`${dir} 里没有 ${app.version} 的安装包 ${name}${others.length > 0 ? `，只有 ${others.join("、")}` : ""}`);
}

const isDirectRun = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) {
  const dir = process.argv[2];
  if (!dir) {
    throw new Error("Usage: windows-installer.mjs <dir>");
  }
  const projectDir = process.env.CI_PROJECT_DIR?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const { productName, version } = JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8"));
  console.log(findWindowsInstaller(dir, { productName, version }));
}
