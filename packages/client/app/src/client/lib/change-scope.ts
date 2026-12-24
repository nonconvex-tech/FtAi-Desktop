import type { GitComparisonOptions } from "@/types/host/git";

export type ChangeScope = "branch" | "uncommitted" | "commit" | "lastTurn";

/**
 * 归一化持久化或路由传入的变更范围：
 * 旧版「已暂存 / 未暂存」已移除，统一迁移至默认「所有更改」（branch → 工作树），
 * 避免升级后落入失效枚举值。
 */
export function normalizeChangeScope(value: unknown): ChangeScope {
  if (
    value === "branch" ||
    value === "uncommitted" ||
    value === "commit" ||
    value === "lastTurn"
  ) {
    return value;
  }
  return "branch";
}

/** 用户在「更改」面板选的范围。换范围后仍记着上次选的分支与提交。 */
export interface ReviewSelection {
  scope: ChangeScope;
  /** 没选过时对比仓库的默认分支。 */
  branch?: string;
  /** 没选过时看最近一次提交。 */
  commit?: string;
  /** 从对话里打开的那一轮；没有时是最新一轮。只在这次运行里有效，不保存。 */
  turnId?: string;
}

/** 读回保存过的选择；没有保存过时为 null。 */
export function normalizeReviewSelection(value: unknown): ReviewSelection | null {
  if (!value || typeof value !== "object") return null;
  const { scope, branch, commit } = value as Record<string, unknown>,
    text = (item: unknown) => (typeof item === "string" && item ? item : undefined);
  return { scope: normalizeChangeScope(scope), branch: text(branch), commit: text(commit) };
}

type ComparisonBases = Pick<GitComparisonOptions, "branches" | "defaultBranch">;

/**
 * 实际对比的范围。不在项目里的会话只有轮次记录；仓库里一个分支都没有时（刚初始化）没有可比的基准，
 * 改看未提交的更改。
 */
export function reviewRange(
  { scope, branch, commit }: ReviewSelection,
  project: boolean,
  bases: ComparisonBases | null,
): { scope: ChangeScope; reference?: string } {
  if (!project) return { scope: "lastTurn" };
  if (scope === "commit") return { scope, reference: commit };
  if (scope !== "branch") return { scope };
  if (!branch && bases && !bases.defaultBranch && !bases.branches.length)
    return { scope: "uncommitted" };
  return { scope, reference: branch };
}
