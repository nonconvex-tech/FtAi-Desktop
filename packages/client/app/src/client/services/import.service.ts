/**
 * 旧版数据导入：Rust 宿主的导入器（apps/rust-host/plugins/importer，命名空间 `ftaiImport`）每次启动在后台跑一轮，
 * 界面经这里看进度、取报告、立即重试，并在每轮结束后取导入会话与项目在旧版里的界面状态（见 import.store.ts）。
 *
 * 宿主只在 `FTAI_IMPORTER=1` 时组合导入器，没组合时订阅永远不回调，界面也就不会调其余方法。
 * 进度流在第一个订阅者到来时才开，订阅方（store）可能晚于第一份进度，所以记下最近一份，订阅时先回放。
 */
import type { ImportedLocalStates, ImportReport, ImportStatus } from "@/types/host/importer";
import type { UnlistenFn } from "@/lib/ipc";
import { logger } from "@/lib/logger";
import { ftaiImport } from "./rust/import.rust";
import { RustHostError } from "./rust/rust-client";

export type {
  ImportedLocalState,
  ImportedLocalStates,
  ImportFailure,
  ImportReport,
  ImportReportItem,
  ImportState,
  ImportStatus,
  ImportStepProgress,
} from "@/types/host/importer";

const handlers = new Set<(status: ImportStatus) => void>();
let latest: ImportStatus | undefined;

function deliver(status: ImportStatus): void {
  latest = status;
  for (const handler of handlers) handler(status);
}

/**
 * 导入器在不在组合里。宿主只在 `FTAI_IMPORTER=1` 时组合它，没组合时方法不存在（`unknown_method`），宿主重启也不会变；
 * 先探一次，免得对不存在的流反复重订、刷警告。
 */
async function importerComposed(): Promise<boolean> {
  try {
    await ftaiImport.report();
    return true;
  } catch (error) {
    if (error instanceof RustHostError && error.code === "unknown_method") return false;
    throw error;
  }
}

let watching = false;

/** 第一个订阅者到来时探一次，导入器在组合里才常驻订阅进度（宿主重启后重订，先推一份当前进度）。 */
function watch(): void {
  if (watching) return;
  watching = true;
  void importerComposed().then((composed) => {
    if (composed) ftaiImport.watch(deliver);
  }, (error: unknown) => {
    watching = false;
    logger.warn("[import] could not reach the importer", error);
  });
}

/** 失败抛 `RustHostError`（带宿主的错误码）。 */
export const importService = {
  /** 订阅导入进度：已有进度时立即回放最近一份，之后每次变化回调一次。 */
  onStatus(handler: (status: ImportStatus) => void): UnlistenFn {
    handlers.add(handler);
    if (latest !== undefined) handler(latest);
    watch();
    return () => { handlers.delete(handler); };
  },

  /** 这一轮的导入报告：没导入的项、带说明的项与旧内容记录的条数。 */
  report: (): Promise<ImportReport> => ftaiImport.report(),

  /** 立即再跑一轮（已完成的跳过，跳过与失败的重新判断）；进展经 `onStatus` 送达。 */
  rerun: (): Promise<void> => ftaiImport.rerun(),

  /** 已导入的会话与项目在旧版里的界面状态（草稿、输入历史、未读，置顶的项目）。 */
  localStates: (): Promise<ImportedLocalStates> => ftaiImport.localStates(),

  /**
   * 导入器有没有起来：宿主答得上来即为 true；不在组合里（没设 `FTAI_IMPORTER=1`）为 null。导入器启用失败时方法同样不存在，
   * 也报 null：宿主协议没有核心插件的状态可查。
   */
  async importerActive(): Promise<boolean | null> {
    return (await importerComposed()) ? true : null;
  },
};
