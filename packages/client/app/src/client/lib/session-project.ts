/**
 * 把跨模板/持久化边界传入的项目归属收敛到领域允许的 `string | null`。
 * fallback 用于新对话入口误收到 DOM 事件等非法值时保留当前归属；历史数据迁移则默认回落无项目。
 */
export function normalizeSessionProjectId(
  projectId: unknown,
  fallback: string | null = null,
): string | null {
  return typeof projectId === "string" || projectId === null ? projectId : fallback;
}
