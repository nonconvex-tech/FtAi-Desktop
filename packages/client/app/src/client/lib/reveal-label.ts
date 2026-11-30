import { isMac, isWindows } from "./platform";

export type RevealInFileManagerKey =
  | "workspaceOpen.revealInFinder"
  | "workspaceOpen.revealInExplorer"
  | "workspaceOpen.revealInFolder";

/**
 * 跨平台「在文件管理器中显示」文案键：
 * macOS 用「在 Finder 中显示」/「Reveal in Finder」，Windows 用资源管理器，Linux 及其他环境回退通用「打开所在文件夹」。
 */
export function revealInFileManagerKey(
  platform: { isMac: boolean; isWindows: boolean } = { isMac, isWindows },
): RevealInFileManagerKey {
  if (platform.isMac) return "workspaceOpen.revealInFinder";
  if (platform.isWindows) return "workspaceOpen.revealInExplorer";
  return "workspaceOpen.revealInFolder";
}
