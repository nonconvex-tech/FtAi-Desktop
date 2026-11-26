import { join, resolve } from "node:path";
import { app } from "electron";

/**
 * 随包二进制（如 officecli，由 scripts/package/prepare-binaries.mjs 组装进 binaries/）的位置。
 * 打包后在 Resources/binaries；开发时在仓库根的 binaries/：开发 runner 直接启动 dist-electron/main/index.js，
 * 主进程模块打包后共用这个 __dirname，按它定位仓库，不依赖启动时的当前目录。
 * 文件不存在时照样返回这个位置，由使用方报缺失。
 */
export function resolveBinaryPath(name: string): string {
  return binariesPath(process.platform === "win32" ? `${name}.exe` : name);
}

function binariesPath(fileName: string): string {
  return app.isPackaged
    ? join(process.resourcesPath, "binaries", fileName)
    : resolve(__dirname, "../../binaries", fileName);
}
