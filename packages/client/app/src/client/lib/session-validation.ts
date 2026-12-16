import type { ActiveChatReasoningEffort, PermissionMode } from "@/types";

// 用 Record 穷举：类型新增成员而这里漏写会编译失败，不会静默丢弃读回的新值。
const PERMISSION_MODES: Record<PermissionMode, true> = { request: true, autoReview: true, full: true };
const REASONING_EFFORTS: Record<ActiveChatReasoningEffort, true> = { low: true, medium: true, high: true, xhigh: true };

/** 持久化数据不受 TypeScript 类型约束，读回的权限模式要先校验。 */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PERMISSION_MODES, value);
}

export function isReasoningEffort(value: unknown): value is ActiveChatReasoningEffort {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(REASONING_EFFORTS, value);
}
