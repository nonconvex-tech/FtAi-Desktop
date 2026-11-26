/**
 * 记忆：Rust 宿主的核心插件 memory（宿主协议 `ftaiMemory.*`，apps/rust-host/plugins/memory）。
 * 支持总开关、后台定期整理开关、账号级全局记忆与项目级记忆的列表/查看/删除，以及手动审阅整理。
 * 失败抛 `RustHostError`，错误码为 `ftai-memory/*`。
 */
import type {
  ConsolidationApplyResult,
  ConsolidationPreview,
  MemoryAccountInfo,
  MemoryContent,
  MemoryEntry,
  MemoryScope,
} from "@/types/host/memory";
import { rustRequest } from "./rust-client";

export type MemoryTarget =
  | string
  | { scope: "account" }
  | { scope: "project"; project: string };

function targetParams(target: MemoryTarget): { scope?: MemoryScope; project?: string } {
  if (typeof target === "string") return { project: target };
  if (target.scope === "account") return { scope: "account" };
  return { scope: "project", project: target.project };
}

export const ftaiMemory = {
  isEnabled: (): Promise<boolean> => rustRequest("ftaiMemory.isEnabled"),
  setEnabled: (enabled: boolean): Promise<void> => rustRequest("ftaiMemory.setEnabled", { enabled }),
  isAutoConsolidateEnabled: (): Promise<boolean> => rustRequest("ftaiMemory.isAutoConsolidateEnabled"),
  setAutoConsolidateEnabled: (enabled: boolean): Promise<void> =>
    rustRequest("ftaiMemory.setAutoConsolidateEnabled", { enabled }),
  accountInfo: (): Promise<MemoryAccountInfo> => rustRequest("ftaiMemory.accountInfo"),
  list: (target: MemoryTarget): Promise<MemoryEntry[]> =>
    rustRequest("ftaiMemory.list", targetParams(target)),
  read: (target: MemoryTarget, name: string): Promise<MemoryContent> =>
    rustRequest("ftaiMemory.read", { ...targetParams(target), name }),
  delete: (target: MemoryTarget, name: string): Promise<void> =>
    rustRequest("ftaiMemory.delete", { ...targetParams(target), name }),
  clear: (target: MemoryTarget): Promise<void> =>
    rustRequest("ftaiMemory.clear", targetParams(target)),
  previewConsolidation: (target: MemoryTarget): Promise<ConsolidationPreview> =>
    rustRequest("ftaiMemory.previewConsolidation", targetParams(target)),
  applyConsolidation: (previewId: string): Promise<ConsolidationApplyResult> =>
    rustRequest("ftaiMemory.applyConsolidation", { previewId }),
  cancelConsolidation: (previewId: string): Promise<void> =>
    rustRequest("ftaiMemory.cancelConsolidation", { previewId }),
};
