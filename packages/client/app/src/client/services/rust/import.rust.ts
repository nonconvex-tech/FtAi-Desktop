/**
 * 旧版数据导入：Rust 宿主的核心插件 importer（宿主协议 `ftaiImport.*`，apps/rust-host/plugins/importer），方法同 0.12 的 remote。
 * 只在 `FTAI_IMPORTER=1` 时组合（apps/rust-host/crates/host/src/importer.rs）；没组合时调用以 `unknown_method` 失败。
 */
import type { ImportedLocalStates, ImportReport, ImportStatus } from "@/types/host/importer";
import { rustRequest, rustWatch } from "./rust-client";

export const ftaiImport = {
  report: (): Promise<ImportReport> => rustRequest("ftaiImport.report"),
  rerun: (): Promise<void> => rustRequest("ftaiImport.rerun"),
  localStates: (): Promise<ImportedLocalStates> => rustRequest("ftaiImport.localStates"),
  /** 常驻订阅进度：订阅时（含宿主重启后重订）先推一份当前进度，之后每次变化推一份。返回停止订阅。 */
  watch: (onStatus: (status: ImportStatus) => void): (() => void) => rustWatch("ftaiImport.watch", null, onStatus),
};
