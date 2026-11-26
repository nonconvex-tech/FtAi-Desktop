/**
 * 存储用量：Rust 宿主的核心插件 storage-usage（宿主协议 `storageUsage.*`，apps/rust-host/plugins/storage-usage）。
 * 失败抛 `RustHostError`。
 */
import type { StorageCategoryUsage } from "@/types/host/storage-usage";
import { rustRequest } from "./rust-client";

export const storageUsage = {
  /** 当场遍历各类的位置，给出每一类的字节数；目录大时要几秒。 */
  measure: (): Promise<StorageCategoryUsage[]> => rustRequest("storageUsage.measure"),
};
