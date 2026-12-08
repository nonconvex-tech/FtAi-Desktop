export type ChangeScope = "branch" | "uncommitted" | "commit" | "lastTurn";

export const CHANGE_SCOPE_OPTIONS: Array<{ id: ChangeScope; labelKey: string }> = [
  { id: "branch", labelKey: "changes.scope.all" },
  { id: "uncommitted", labelKey: "changes.scope.uncommitted" },
  { id: "commit", labelKey: "changes.scope.commit" },
  { id: "lastTurn", labelKey: "changes.scope.lastTurn" },
];

/**
 * 归一化持久化或路由传入的变更范围：
 * 旧版「已暂存 / 未暂存」已移除，统一迁移至默认「所有更改」（branch → 工作树），
 * 避免升级后落入失效枚举值。
 */
export function normalizeChangeScope(
  value: unknown,
  legacyGitMode = false,
): ChangeScope {
  if (
    value === "branch" ||
    value === "uncommitted" ||
    value === "commit" ||
    value === "lastTurn"
  ) {
    return value;
  }
  if (value === "staged" || value === "unstaged" || legacyGitMode) {
    return "branch";
  }
  return "branch";
}
