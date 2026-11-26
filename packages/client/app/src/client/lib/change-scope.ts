export type ChangeScope = "staged" | "unstaged" | "commit" | "branch" | "lastTurn";

export const CHANGE_SCOPE_OPTIONS: Array<{ id: ChangeScope; labelKey: string }> = [
  { id: "staged", labelKey: "changes.scope.staged" },
  { id: "unstaged", labelKey: "changes.scope.unstaged" },
  { id: "commit", labelKey: "changes.scope.commit" },
  { id: "branch", labelKey: "changes.scope.branch" },
  { id: "lastTurn", labelKey: "changes.scope.lastTurn" },
];
