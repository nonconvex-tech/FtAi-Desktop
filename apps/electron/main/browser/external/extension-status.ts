import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import channels from "../../../../browser-extension/channels.json";
import { isRecord } from "@shared/browser/external/protocol";
import type { BrowserChannel } from "./channel";

async function isDirectory(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
}

async function profileHasExtension(profile: string, id: string): Promise<boolean> {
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
        const path = section[id].path;
        // 已解压扩展可位于配置外；相对路径可能基于配置根或 Extensions。
        // 只核对目录存在，不读取扩展内容，也不依赖 Chrome 私有的启用标记。
        if (typeof path === "string" && path) {
          if (await isDirectory(resolve(profile, path)) || await isDirectory(resolve(profile, "Extensions", path))) return true;
        } else if (path == null && await isDirectory(join(profile, "Extensions", id))) return true;
      }
    }
    // 可读的安全配置是权威快照，避免旧 Preferences 或卸载残留目录把已移除扩展报成已安装。
    return false;
  }
  // 缺失、损坏或无权限时保守退到当前 ID 的目录，不让某个配置损坏影响其他配置。
  return isDirectory(join(profile, "Extensions", id));
}

/** macOS 上 Google Chrome 的用户数据目录（各配置目录与 External Extensions 都在它下面）。 */
export function defaultChromeDirectory(): string {
  return join(homedir(), "Library", "Application Support", "Google", "Chrome");
}

/**
 * 要扫描的 Chrome 配置目录：Chrome 根目录本身加它下面每个一级子目录，不往下递归。
 * 扩展检测与「是否移除过」共用这一个范围，两者对「本机 Chrome」的理解才一致。
 */
export async function chromeProfileDirectories(root: string): Promise<string[]> {
  const profiles = [root];
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory()) profiles.push(join(root, entry.name));
    }
  } catch { /* 根目录不可读时仍尝试根配置，不扩大扫描范围。 */ }
  return profiles;
}

export async function detectChromeExtension(options: { channel: BrowserChannel; chromeDirectory?: string }): Promise<boolean> {
  const profiles = await chromeProfileDirectories(options.chromeDirectory ?? defaultChromeDirectory());
  for (const profile of profiles) {
    if (await profileHasExtension(profile, channels[options.channel].extensionId)) return true;
  }
  return false;
}
