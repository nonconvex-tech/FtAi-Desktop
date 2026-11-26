/**
 * 能力包：Rust 宿主的插件 packs（宿主协议 `ftaiPacks.*`，apps/rust-host/plugins/packs），方法与 0.12 的 remote 一一对应，
 * 参数改按名字传。失败抛 `RustHostError`，错误码同 0.12（`ftai-packs/*`，来源不合规是 `ftai-install/source-invalid`，
 * 官方市场是 `ftai-market/*`）。
 */
import type {
  PackEntry,
  PackEvent,
  PackInstallOptions,
  PackInstallResult,
  PackInstallSource,
  PackOfficialMarket,
} from "@/types/host/packs";
import { rustRequest, rustWatch } from "./rust-client";

export const ftaiPacks = {
  list: (): Promise<PackEntry[]> => rustRequest("ftaiPacks.list"),
  setEnabled: (id: string, enabled: boolean): Promise<void> => rustRequest("ftaiPacks.setEnabled", { id, enabled }),
  /** 安装；同名又没给 `conflictAction` 时交回冲突。`signal` 中止时宿主停掉下载与 git。 */
  add: (source: PackInstallSource, options: PackInstallOptions, signal?: AbortSignal): Promise<PackInstallResult> =>
    rustRequest("ftaiPacks.add", { source, options }, signal),
  delete: (id: string): Promise<void> => rustRequest("ftaiPacks.delete", { id }),
  /** 官方市场的索引；服务端没有配置市场时为 null。 */
  officialMarket: (signal?: AbortSignal): Promise<PackOfficialMarket | null> => rustRequest("ftaiPacks.officialMarket", null, signal),
  /** 常驻订阅变化推送（每次订阅宿主先推一次 `changed`），返回停止订阅。 */
  watch: (onEvent: (event: PackEvent) => void): (() => void) => rustWatch("ftaiPacks.watch", null, onEvent),
};
