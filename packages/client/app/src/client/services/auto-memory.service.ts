/**
 * 自动记忆：开关与定期整理开关存在 Rust 宿主的核心插件 memory 上（`FTAI_HOST_HOME/memories.json`，均默认开），
 * 改了从下一次模型请求起生效；设置页的「管理记忆」支持账号级全局记忆与各本机项目记忆的查看、删除与审阅整理。
 */
import type {
  ConsolidationApplyResult,
  ConsolidationPreview,
  MemoryAccountInfo,
  MemoryContent,
  MemoryEntry,
} from "@/types/host/memory";
import { ftaiMemory, type MemoryTarget } from "./rust/memory.rust";
import { RustHostError } from "./rust/rust-client";

export type { MemoryTarget };

/**
 * 宿主拒绝的原因：
 * - `stateUnreadable`：`memories.json` 读不了（`detail` 原样显示）
 * - `writeFailed`：保存开关失败
 * - `noModel`：当前没有可用于记忆整理的模型
 * - `previewNotFound`：整理预览不存在或已应用
 * - `stalePreview`：审阅期间记忆已变化，需重新整理
 * - `consolidationFailed`：整理过程失败或触发保护
 * - `failed`：其余失败（连接断开等）
 */
export type AutoMemoryErrorCode =
  | "stateUnreadable"
  | "writeFailed"
  | "noModel"
  | "previewNotFound"
  | "stalePreview"
  | "consolidationFailed"
  | "failed";

export class AutoMemoryError extends Error {
  constructor(readonly code: AutoMemoryErrorCode, readonly detail = "") {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "AutoMemoryError";
  }
}

const CODES: Record<string, AutoMemoryErrorCode> = {
  "ftai-memory/state-unreadable": "stateUnreadable",
  "ftai-memory/write-failed": "writeFailed",
  "ftai-memory/no-model": "noModel",
  "ftai-memory/preview-not-found": "previewNotFound",
  "ftai-memory/stale-preview": "stalePreview",
  "ftai-memory/consolidation-failed": "consolidationFailed",
};

/** 宿主的错误码与 details（`{ reason }`）翻成 {@link AutoMemoryError}；连接断开等其余失败归为 `failed`。 */
function fail(code: string, message: string, details: unknown): never {
  const reason = (details as { reason?: unknown } | undefined)?.reason;
  throw new AutoMemoryError(CODES[code] ?? "failed", typeof reason === "string" ? reason : message);
}

/** 宿主的失败（`RustHostError`）翻译，其余（如中止）原样抛。 */
async function rescue<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (!(error instanceof RustHostError)) throw error;
    fail(error.code, error.message, error.details);
  }
}

export const autoMemoryService = {
  isEnabled: (): Promise<boolean> => rescue(ftaiMemory.isEnabled()),
  setEnabled: (enabled: boolean): Promise<void> => rescue(ftaiMemory.setEnabled(enabled)),
  isAutoConsolidateEnabled: (): Promise<boolean> => rescue(ftaiMemory.isAutoConsolidateEnabled()),
  setAutoConsolidateEnabled: (enabled: boolean): Promise<void> =>
    rescue(ftaiMemory.setAutoConsolidateEnabled(enabled)),
  accountInfo: (): Promise<MemoryAccountInfo> => rescue(ftaiMemory.accountInfo()),
  list: (target: MemoryTarget): Promise<MemoryEntry[]> => rescue(ftaiMemory.list(target)),
  read: (target: MemoryTarget, name: string): Promise<MemoryContent> => rescue(ftaiMemory.read(target, name)),
  remove: (target: MemoryTarget, name: string): Promise<void> => rescue(ftaiMemory.delete(target, name)),
  clear: (target: MemoryTarget): Promise<void> => rescue(ftaiMemory.clear(target)),
  previewConsolidation: (target: MemoryTarget): Promise<ConsolidationPreview> =>
    rescue(ftaiMemory.previewConsolidation(target)),
  applyConsolidation: (previewId: string): Promise<ConsolidationApplyResult> =>
    rescue(ftaiMemory.applyConsolidation(previewId)),
  cancelConsolidation: (previewId: string): Promise<void> => rescue(ftaiMemory.cancelConsolidation(previewId)),
};
