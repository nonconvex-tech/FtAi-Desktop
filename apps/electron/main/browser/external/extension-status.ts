import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import channels from "../../../../browser-extension/channels.json";
import { isRecord, type ExternalInstallSource } from "@shared/browser/external/protocol";
import type { BrowserChannel } from "./channel";

async function isDirectory(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
}

/**
 * 一个配置目录里本扩展的记录：
 * - `{ location }`：装着（配置里有条目、扩展目录也在），带 Chrome 记着的来源编号（可能缺失）；
 * - `null`：有可读的配置，但没装；
 * - `undefined`：两份配置都缺失、损坏或无权限，读不出来，由调用方决定怎么兜底。
 */
type ProfileExtensionEntry = { location: unknown } | null | undefined;

async function readProfileExtension(profile: string, id: string): Promise<ProfileExtensionEntry> {
  for (const name of ["Secure Preferences", "Preferences"]) {
    let preferences: unknown;
    try {
      preferences = JSON.parse(await readFile(join(profile, name), "utf8"));
      if (!isRecord(preferences)) continue;
    } catch { continue; }
    const extensions = preferences.extensions;
    if (isRecord(extensions)) {
      for (const section of [extensions.settings, extensions.opsettings]) {
        if (!isRecord(section) || !isRecord(section[id])) continue;
        const { path, location } = section[id];
        // 已解压扩展可位于配置外；相对路径可能基于配置根或 Extensions。
        // 只核对目录存在，不读取扩展内容，也不依赖 Chrome 私有的启用标记；配置里有条目但目录已不在算没装（卸载残留）。
        if (typeof path === "string" && path) {
          if (await isDirectory(resolve(profile, path)) || await isDirectory(resolve(profile, "Extensions", path))) return { location };
        } else if (path == null && await isDirectory(join(profile, "Extensions", id))) return { location };
      }
    }
    // 可读的安全配置是权威快照，避免旧 Preferences 或卸载残留目录把已移除扩展报成已安装。
    return null;
  }
  return undefined;
}

/**
 * 扫描本机 Chrome 得出本档位扩展装没装、装的方式，同一遍读配置一起算：
 * - `installed`：任一配置目录装着；配置读不出来的目录保守退到当前 ID 的目录在不在，不让某个配置损坏影响判断；
 * - `source`：按扫描顺序（见 {@link chromeProfileDirectories}）第一个装着的配置目录记着的安装方式；
 *   读不出来的目录不知道方式，跳过；都没装为 null。
 */
export async function scanChromeExtension(options: { channel: BrowserChannel; chromeDirectory?: string }): Promise<{ installed: boolean; source: ExternalInstallSource | null }> {
  const id = channels[options.channel].extensionId;
  let installed = false;
  let source: ExternalInstallSource | null = null;
  for (const profile of await chromeProfileDirectories(options.chromeDirectory ?? defaultChromeDirectory())) {
    const entry = await readProfileExtension(profile, id);
    if (entry) {
      installed = true;
      source = installSourceFromLocation(entry.location);
      break;
    }
    if (entry === undefined && await isDirectory(join(profile, "Extensions", id))) installed = true;
  }
  return { installed, source };
}

/** Google Chrome 的用户数据目录：macOS 在 Library/Application Support 下，Windows 在 %LOCALAPPDATA%\Google\Chrome\User Data。 */
export function defaultChromeDirectory(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    return join(localAppData, "Google", "Chrome", "User Data");
  }
  return join(homedir(), "Library", "Application Support", "Google", "Chrome");
}

/**
 * 要扫描的 Chrome 配置目录：Chrome 根目录本身加它下面每个一级子目录，不往下递归。
 * 扩展检测与「是否移除过」共用这一个范围，两者对「本机 Chrome」的理解才一致。
 * 顺序固定为根目录在前、子目录按名字排序：`readdir` 的返回顺序随文件系统而定，
 * 多个配置目录都装着时「取第一个装着的」的安装方式要有确定的结果。
 */
export async function chromeProfileDirectories(root: string): Promise<string[]> {
  const names: string[] = [];
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory()) names.push(entry.name);
    }
  } catch { /* 根目录不可读时仍尝试根配置，不扩大扫描范围。 */ }
  // 按码位比较，不随系统语言变
  names.sort();
  return [root, ...names.map((name) => join(root, name))];
}

export async function detectChromeExtension(options: { channel: BrowserChannel; chromeDirectory?: string }): Promise<boolean> {
  return (await scanChromeExtension(options)).installed;
}

/**
 * Chrome 配置里扩展记着的来源编号（`extensions.settings[<扩展ID>].location`）换算成安装方式：
 * `1` 应用商店、`6` 外部安装、`4` 离线包（解压版），其余任何值（含字符串与缺失）为其他。
 * 编号是 Chrome 内部的 `ManifestLocation` 枚举值（实测）；只认数字，别的类型一律按其他，不猜。
 */
export function installSourceFromLocation(location: unknown): ExternalInstallSource {
  switch (location) {
    case 1: return "webstore";
    case 6: return "external";
    case 4: return "unpacked";
    default: return "other";
  }
}

/**
 * 读本机 Chrome 配置得出本档位扩展的安装方式：扫描范围同 {@link detectChromeExtension}，
 * 读 `Secure Preferences` 与 `Preferences` 里该扩展的来源编号；哪个配置都没装为 null，损坏的文件跳过、不报错。
 */
export async function detectChromeInstallSource(options: { channel: BrowserChannel; chromeDirectory?: string }): Promise<ExternalInstallSource | null> {
  return (await scanChromeExtension(options)).source;
}
