/**
 * 菜单栏图标菜单里插件一块的应用图标（`trayMenu` 契约的 `icons`）：只收 `data:image/` 地址，每个不超过
 * TRAY_SECTION_ICON_MAX_CHARS 个字符，取前 TRAY_SECTION_ICON_LIMIT 个；不合要求的先去掉，不占名额。
 *
 * 渲染进程同步前按它截断，主进程收到后按它再筛一遍：过 IPC 的载荷与渲染进程的去重键有上限，
 * 主进程每次同步最多解码这么多张（解不出的也算一次，不往后补）。
 */
export const TRAY_SECTION_ICON_LIMIT = 3;
export const TRAY_SECTION_ICON_MAX_CHARS = 64 * 1024;

export function pickTraySectionIcons(icons: unknown): string[] {
  if (!Array.isArray(icons)) return [];
  return icons
    .filter((icon): icon is string => typeof icon === "string" && icon.startsWith("data:image/") && icon.length <= TRAY_SECTION_ICON_MAX_CHARS)
    .slice(0, TRAY_SECTION_ICON_LIMIT);
}
