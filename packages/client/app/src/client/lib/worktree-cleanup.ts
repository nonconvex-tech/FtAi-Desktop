/** 配额规划只依赖这些管理视图字段，纯函数测试不必带上状态库与宿主接口。 */
export interface WorktreeCleanupItem {
  path: string;
  projectPath: string | null;
  modifiedMs: number;
}

export interface WorktreeCleanupOwner {
  path: string;
  updatedAt: number;
  protected: boolean;
}

export interface WorktreeCleanupPlan<T extends WorktreeCleanupItem> {
  candidates: T[];
  eligibleCount: number;
  protectedCount: number;
}

/**
 * Codex 式配额规划：保护项不占普通名额；ownerless 优先回收，随后回收最旧对话。
 * 新近 ownerless 有缓冲期，多 owner 视为共享/永久语义并保守保护。
 */
export function planWorktreeCleanup<T extends WorktreeCleanupItem>(input: {
  managed: readonly T[];
  owners: readonly WorktreeCleanupOwner[];
  protectedPaths: ReadonlySet<string>;
  keepCount: number;
  ownerlessGraceMs: number;
  nowMs: number;
}): WorktreeCleanupPlan<T> {
  const ownersByPath = new Map<string, WorktreeCleanupOwner[]>();
  for (const owner of input.owners) {
    const owners = ownersByPath.get(owner.path) ?? [];
    owners.push(owner);
    ownersByPath.set(owner.path, owners);
  }

  const ownerless: Array<{ item: T; age: number }> = [];
  const owned: Array<{ item: T; age: number }> = [];
  for (const item of input.managed) {
    const owners = ownersByPath.get(item.path) ?? [];
    if (
      !item.projectPath
      || input.protectedPaths.has(item.path)
      || owners.length > 1
      || owners.some((owner) => owner.protected)
    ) continue;

    if (owners.length === 0) {
      if (input.nowMs - item.modifiedMs < input.ownerlessGraceMs) continue;
      ownerless.push({ item, age: item.modifiedMs });
    } else {
      owned.push({ item, age: owners[0].updatedAt });
    }
  }

  const byAgeAndPath = (left: { item: T; age: number }, right: { item: T; age: number }) =>
    left.age - right.age || left.item.path.localeCompare(right.item.path);
  ownerless.sort(byAgeAndPath);
  owned.sort(byAgeAndPath);
  const eligible = [...ownerless, ...owned];
  const deleteCount = Math.max(0, eligible.length - Math.max(0, input.keepCount));
  return {
    candidates: eligible.slice(0, deleteCount).map(({ item }) => item),
    eligibleCount: eligible.length,
    protectedCount: input.managed.length - eligible.length,
  };
}
