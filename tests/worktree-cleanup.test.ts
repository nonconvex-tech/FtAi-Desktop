import { test, expect } from "vitest";
import { planWorktreeCleanup } from "@/lib/worktree-cleanup.ts";

function item(path: string, modifiedMs: number, projectPath: string | null = "/repo") {
  return { path, modifiedMs, projectPath };
}

test("受保护工作树不占普通保留名额", () => {
  const managed = Array.from({ length: 18 }, (_, index) => item(`/wt/${index}`, index));
  const owners = managed.map((entry, index) => ({
    path: entry.path,
    updatedAt: index,
    protected: index >= 15,
  }));

  const plan = planWorktreeCleanup({
    managed,
    owners,
    protectedPaths: new Set<string>(),
    keepCount: 15,
    ownerlessGraceMs: 100,
    nowMs: 1_000,
  });

  expect(plan.candidates).toStrictEqual([]);
  expect(plan.eligibleCount).toBe(15);
  expect(plan.protectedCount).toBe(3);
});

test("超过普通上限时先清 ownerless，再清最旧对话", () => {
  const managed = [
    item("/wt/orphan", 1),
    ...Array.from({ length: 16 }, (_, index) => item(`/wt/owned-${index}`, 100 + index)),
  ];
  const owners = managed.slice(1).map((entry, index) => ({
    path: entry.path,
    updatedAt: index,
    protected: false,
  }));

  const plan = planWorktreeCleanup({
    managed,
    owners,
    protectedPaths: new Set<string>(),
    keepCount: 15,
    ownerlessGraceMs: 100,
    nowMs: 1_000,
  });

  expect(plan.candidates.map((entry) => entry.path)).toStrictEqual(["/wt/orphan", "/wt/owned-0"]);
});

test("新 ownerless、共享绑定和主仓库不可达目录均受保护", () => {
  const managed = [
    item("/wt/new-orphan", 950),
    item("/wt/shared", 1),
    item("/wt/unreachable", 1, null),
    item("/wt/regular", 1),
  ];
  const owners = [
    { path: "/wt/shared", updatedAt: 1, protected: false },
    { path: "/wt/shared", updatedAt: 2, protected: false },
    { path: "/wt/regular", updatedAt: 3, protected: false },
  ];

  const plan = planWorktreeCleanup({
    managed,
    owners,
    protectedPaths: new Set<string>(),
    keepCount: 0,
    ownerlessGraceMs: 100,
    nowMs: 1_000,
  });

  expect(plan.candidates.map((entry) => entry.path)).toStrictEqual(["/wt/regular"]);
  expect(plan.protectedCount).toBe(3);
});
