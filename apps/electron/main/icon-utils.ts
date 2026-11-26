import * as electron from "electron";
import { join } from "node:path";
import { existsSync } from "node:fs";

/**
 * 获取应用图标搜索基准路径列表（兼顾源码开发环境与打包生产环境）。
 */
function getIconSearchBases(): string[] {
  let appPath: string | null = null;
  try {
    // 打包成 ESM 后部分环境只在 default 上挂载 electron 的导出。
    const app = electron.app ?? (electron as { default?: typeof electron }).default?.app;
    if (app && typeof app.getAppPath === "function") {
      appPath = app.getAppPath();
    }
  } catch {
    // 单元测试或非标准环境未 mock app 时安全降级
  }

  const devIconsDir = process.env.ELECTRON_DEV_ICONS_DIR?.trim() || null;
  return [
    devIconsDir,
    join(__dirname, "../../../resources/icons"),
    join(__dirname, "../../resources/icons"),
    appPath ? join(appPath, "resources/icons") : null,
    process.resourcesPath ? join(process.resourcesPath, "icons") : null,
    process.resourcesPath ? join(process.resourcesPath, "resources/icons") : null,
    join(process.cwd(), "resources/icons"),
  ].filter((p): p is string => Boolean(p));
}

/**
 * 解析主应用图标路径（供 macOS Dock 图标、Windows/Linux 窗口图标使用）。
 * 优先级按照各平台最佳适配格式顺序探测。
 */
export function resolveAppIconPath(): string | null {
  const isMac = process.platform === "darwin";
  const isWin = process.platform === "win32";

  const iconCandidates = isMac
    ? ["icon.png", "128x128@2x.png", "icon.icns", "32x32.png"]
    : isWin
    ? ["icon.ico", "icons/icon.ico", "icon.png", "32x32.png"]
    : ["icon.png", "128x128.png", "32x32.png"];

  const searchBases = getIconSearchBases();

  for (const base of searchBases) {
    for (const file of iconCandidates) {
      const fullPath = join(base, file);
      if (existsSync(fullPath)) {
        return fullPath;
      }
    }
  }

  return null;
}

/**
 * 托盘图标解析：支持多平台及开发/打包运行环境。
 */
export function resolveTrayIconPath(): string | null {
  const isMac = process.platform === "darwin";
  const iconCandidates = isMac
    ? [
        "tray-macos-template.png",
        "icons/tray-macos-template.png",
        "tray-macos-template@2x.png",
        "icons/tray-macos-template@2x.png",
        "32x32.png",
        "icon.png",
      ]
    : [
        "icon.ico",
        "icons/icon.ico",
        "32x32.png",
        "icons/32x32.png",
        "icon.png",
      ];

  const searchBases = getIconSearchBases();

  for (const base of searchBases) {
    for (const file of iconCandidates) {
      const fullPath = join(base, file);
      if (existsSync(fullPath)) {
        return fullPath;
      }
    }
  }

  return null;
}
