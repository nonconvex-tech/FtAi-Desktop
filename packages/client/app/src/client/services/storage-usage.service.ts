/**
 * 设置页「存储空间」：FtAi 各类数据在本机占了多少，由宿主当场统计（docs/features/storage-usage.md）。只读。
 */
import type { StorageCategoryUsage } from "@/types/host/storage-usage";
import { storageUsage } from "./rust/storage-usage.rust";

export type { StorageCategoryUsage, StorageCoreCategory } from "@/types/host/storage-usage";

export const storageUsageService = {
  /** 每一类的字节数，顺序不定；位置不存在的类为 0。 */
  measure(): Promise<StorageCategoryUsage[]> {
    return storageUsage.measure();
  },
};
