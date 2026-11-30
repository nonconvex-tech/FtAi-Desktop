/**
 * 能力包：Rust 宿主的插件 packs（宿主协议 `ftaiPacks.*`，apps/rust-host/plugins/packs）。
 * 失败抛 `RustHostError`，错误码为 `ftai-packs/*`（来源不合规是 `ftai-install/source-invalid`）。
 */
import type {
  PackEntry,
  PackEvent,
  PackInstallOptions,
  PackInstallResult,
  PackInstallSource,
  PackMarket,
} from "@/types/host/packs";
import { rustRequest, rustWatch } from "./rust-client";

export const ftaiPacks = {
  list: (): Promise<PackEntry[]> => rustRequest("ftaiPacks.list"),
  setEnabled: (id: string, enabled: boolean): Promise<void> => rustRequest("ftaiPacks.setEnabled", { id, enabled }),
  /** 安装；同名又没给 `conflictAction` 时交回冲突。`signal` 中止时宿主停掉下载与 git。 */
  add: (source: PackInstallSource, options: PackInstallOptions, signal?: AbortSignal): Promise<PackInstallResult> =>
    rustRequest("ftaiPacks.add", { source, options }, signal),
  delete: (id: string): Promise<void> => rustRequest("ftaiPacks.delete", { id }),
  /** 官方能力包市场目录（含宿主算好的本机状态）；`refresh: true` 绕过缓存并顺带触发后台预装检查。 */
  market: (refresh = false, signal?: AbortSignal): Promise<PackMarket> =>
    rustRequest("ftaiPacks.market", { refresh }, signal),
  /** 从官方能力包市场安装或原地升级 `<name>@market`。 */
  installFromMarket: (name: string, signal?: AbortSignal): Promise<PackEntry> =>
    rustRequest("ftaiPacks.installFromMarket", { name }, signal),
  /** 常驻订阅变化推送（每次订阅宿主先推一次 `changed`），返回停止订阅。 */
  watch: (onEvent: (event: PackEvent) => void): (() => void) => rustWatch("ftaiPacks.watch", null, onEvent),
};
