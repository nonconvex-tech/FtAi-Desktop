import { defineInvoke, type IpcContractGroup } from "./contract";

/**
 * 桌面端偏好（主进程 preferences.json）。值是任意可 JSON 序列化的数据，
 * 具体形状由各偏好的使用方约定，契约层不做约束。
 */
export const preferencesIpc = {
  /** key 不存在时返回 fallback。 */
  get: defineInvoke<{ key: string; fallback?: unknown }, unknown>("ftai_preference_get"),
  /** requireCommit 为 true 时落盘失败即报错，不留下只在内存里生效的值。 */
  set: defineInvoke<{ key: string; value: unknown; requireCommit?: boolean }, boolean>("ftai_preference_set"),
  remove: defineInvoke<{ key: string }, boolean>("ftai_preference_remove"),
  keys: defineInvoke<void, string[]>("ftai_preference_keys"),
} as const satisfies IpcContractGroup;
