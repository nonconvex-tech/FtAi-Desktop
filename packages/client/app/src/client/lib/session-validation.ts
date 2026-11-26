import type { ActiveChatReasoningEffort, PermissionMode } from "@/types";

const PERMISSION_MODES = new Set<unknown>(["request", "autoReview", "full"] satisfies PermissionMode[]);
const REASONING_EFFORTS = new Set<unknown>(["low", "medium", "high", "xhigh"] satisfies ActiveChatReasoningEffort[]);

/** 持久化数据不受 TypeScript 类型约束，读回的权限模式要先校验。 */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return PERMISSION_MODES.has(value);
}

export function isReasoningEffort(value: unknown): value is ActiveChatReasoningEffort {
  return REASONING_EFFORTS.has(value);
}
