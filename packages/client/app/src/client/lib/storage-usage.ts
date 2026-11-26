/**
 * 设置页「存储空间」的行与大小的显示（docs/features/storage-usage.md）。宿主给出各类的字节数，这里只决定怎么列、怎么写。
 */
import type { PluginStorage } from "@/types/host/plugin-storage";
import type { StorageCategoryUsage, StorageCoreCategory } from "@/types/host/storage-usage";
import { isMac } from "./platform";

export type StorageRow =
  | { kind: "core"; id: StorageCoreCategory; bytes: number }
  | { kind: "feature"; plugin: string; title: string; bytes: number }
  /** 单列出来的 TS 插件：用户装的，或已卸载、留下了数据的。 */
  | { kind: "plugin"; name: string; title: string; uninstalled: boolean; bytes: number };

/**
 * 页面上的各行与总计。`title` 给出一方功能的名称：远程开关停用了的功能（「功能与插件」页没有这一行）取不到名称，它的数据计入
 * 「其他」，不出现界面上找不到的功能名。
 *
 * `plugins` 是各 TS 插件的缓存与数据（宿主的 `tsPlugins.storage`）：用户装的与已卸载留下的各占一行，像一方功能那样与其他
 * 各类并列，从「插件」一类里扣掉，各行之和仍是总计；随应用分发的、只在 profile 里的留在「插件」里。两边是分开统计的，统计
 * 期间有文件变化时「插件」一类可能算成负数，按 0 计。`pluginTitle` 给出插件的名称。
 *
 * 0 字节的不列；从大到小排，「其他」始终在最后。
 */
export function storageRows(
  usage: readonly StorageCategoryUsage[],
  title: (plugin: string) => string | undefined,
  plugins: readonly PluginStorage[] = [],
  pluginTitle: (plugin: PluginStorage) => string = (plugin) => plugin.name,
): { total: number; rows: StorageRow[] } {
  const listed: StorageRow[] = plugins
    .filter((plugin) => plugin.owner === "installed" || plugin.owner === "uninstalled")
    .map((plugin): StorageRow => ({
      kind: "plugin",
      name: plugin.name,
      title: pluginTitle(plugin),
      uninstalled: plugin.owner === "uninstalled",
      bytes: plugin.cacheBytes + plugin.dataBytes,
    }));
  const carved = listed.reduce((sum, row) => sum + row.bytes, 0);
  let other = 0;
  const rows: StorageRow[] = [...listed];
  for (const entry of usage) {
    if (entry.kind === "core") {
      if (entry.id === "other") other += entry.bytes;
      else if (entry.id === "plugins") rows.push({ kind: "core", id: "plugins", bytes: Math.max(0, entry.bytes - carved) });
      else rows.push({ kind: "core", id: entry.id, bytes: entry.bytes });
      continue;
    }
    const name = title(entry.plugin);
    if (name === undefined) other += entry.bytes;
    else rows.push({ kind: "feature", plugin: entry.plugin, title: name, bytes: entry.bytes });
  }
  const shown = rows.filter((row) => row.bytes > 0).sort((a, b) => b.bytes - a.bytes);
  if (other > 0) shown.push({ kind: "core", id: "other", bytes: other });
  return { total: shown.reduce((sum, row) => sum + row.bytes, 0), rows: shown };
}

const UNITS = ["kilobyte", "megabyte", "gigabyte", "terabyte"] as const;

/**
 * 字节数的显示，`base` 跟随系统：macOS 按 1000 进位（同访达），Windows 按 1024（同资源管理器）。最多一位小数，最小单位 kB；
 * 不足 0.1 kB 的非零大小按 0.1 kB 显示，免得写成 0。
 */
export function formatStorageSize(bytes: number, locale: string, base: 1000 | 1024): string {
  let exponent = 1;
  while (exponent < UNITS.length && bytes >= base ** (exponent + 1)) exponent++;
  let value = bytes / base ** exponent;
  // 999.96 MB 四舍五入后是 1000 MB，进到下一个单位写成 1 GB
  if (exponent < UNITS.length && Math.round(value * 10) / 10 >= base) {
    exponent++;
    value = bytes / base ** exponent;
  }
  if (bytes > 0) value = Math.max(value, 0.1);
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: UNITS[exponent - 1],
    unitDisplay: "short",
    maximumFractionDigits: 1,
  }).format(value);
}

/** 按本机系统的进位显示字节数：macOS 的访达按 1000，Windows 的资源管理器按 1024。存储空间页与插件的卸载确认、详情共用。 */
export function formatLocalStorageSize(bytes: number, locale: string): string {
  return formatStorageSize(bytes, locale, isMac ? 1000 : 1024);
}
