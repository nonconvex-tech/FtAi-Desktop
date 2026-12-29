/**
 * electron-builder afterPack：把宿主运行时（dist-host-runtime，由 scripts/package/prepare-host-runtime.mjs 生成）
 * 原样复制到应用的 Resources/host-runtime：主进程从这里取页面的静态文件，Rust 宿主从这里起插件运行时；再写下 Rust 宿主的安装说明，
 * 最后关掉主程序里的 Node 开关（scripts/lib/node-fuses.mjs）。
 *
 * 不用 extraResources：electron-builder 会从中滤掉 node_modules，而宿主运行时就是一棵 node_modules。
 * afterPack 在签名之前执行，macOS 签名会覆盖这里复制进去的原生模块。
 */

const { cpSync, existsSync } = require("node:fs");
const { join } = require("node:path");

exports.default = async function afterPack(context) {
  const source = join(context.packager.projectDir, "dist-host-runtime");
  if (!existsSync(join(source, "plugin-runtime", "lib", "main.js"))) {
    throw new Error("after-pack: dist-host-runtime is missing; run `pnpm prepare:host-runtime` first");
  }
  const resources = context.electronPlatformName === "darwin"
    ? join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
    : join(context.appOutDir, "resources");
  // .bin 下的符号链接保持为链接（指向同一棵树内），不展开成文件副本
  cpSync(source, join(resources, "host-runtime"), { recursive: true, verbatimSymlinks: true });
  // Rust 宿主的安装说明：宿主按它找包里的其余部分（scripts/lib/host-install.mjs）；仓库 binaries/ 里的开发版那份不进包
  const { packagedInstall, writeInstallFile } = await import("../lib/host-install.mjs");
  writeInstallFile(join(resources, "binaries"), packagedInstall({
    platform: context.electronPlatformName,
    // macOS 的 Contents/MacOS/<名字> 与 Windows 的 <名字>.exe 都取 productFilename
    executable: context.packager.appInfo.productFilename,
    version: context.packager.appInfo.version,
  }));
  const { closeNodeFuses } = await import("../lib/node-fuses.mjs");
  await closeNodeFuses(context);
};
