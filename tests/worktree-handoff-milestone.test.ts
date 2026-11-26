import { test, expect } from "vitest";
import {
  applyWorktreeHandoffProgress,
  completeWorktreeHandoffMilestone,
  createWorktreeHandoffMilestone,
  failWorktreeHandoffMilestone,
  rollbackWorktreeHandoffMilestone,
} from "@/lib/worktree-handoff-milestone.ts";
import type {
  WorktreeHandoffFailure,
  WorktreeHandoffTransaction,
} from "@/types/index.ts";
import type {
  WorktreeHandoffPreflight,
  WorktreeHandoffResult,
} from "@/services/worktree.service.ts";

const transaction: WorktreeHandoffTransaction = {
  id: "handoff-1",
  direction: "managedToLocal",
  sourcePath: "/managed/task",
  targetPath: "/repo",
  targetCwd: "/repo",
  displacedCheckout: { kind: "branch", branch: "main" },
  milestoneMessageId: "message-1",
  startedAt: 10,
};

const preflight: WorktreeHandoffPreflight = {
  ready: true,
  direction: "managedToLocal",
  source: {
    path: "/managed/task",
    name: "task",
    branch: "task",
    head: "a".repeat(40),
    isMain: false,
    isManaged: true,
    exists: true,
    dirty: true,
  },
  target: {
    path: "/repo",
    name: "repo",
    branch: "main",
    head: "b".repeat(40),
    isMain: true,
    isManaged: false,
    exists: true,
    dirty: false,
  },
  issue: null,
};

test("Handoff 进度按步骤推进，重复完成事件保持幂等", () => {
  const initial = createWorktreeHandoffMilestone(transaction, preflight);
  const started = applyWorktreeHandoffProgress(initial, {
    kind: "progress",
    stage: "captureSource",
    completed: false,
    movedChanges: null,
  }, 21);
  expect(started.currentStage).toBe("captureSource");
  expect(started.completedStages).toStrictEqual([]);

  const completed = applyWorktreeHandoffProgress(started, {
    kind: "progress",
    stage: "captureSource",
    completed: true,
    movedChanges: true,
  }, 22);
  const duplicate = applyWorktreeHandoffProgress(completed, {
    kind: "progress",
    stage: "captureSource",
    completed: true,
    movedChanges: true,
  }, 23);
  expect(duplicate.completedStages).toStrictEqual(["captureSource"]);
  expect(duplicate.movedChanges).toBe(true);
});

test("Handoff 完成、失败、恢复中与回滚状态保留稳定结构", () => {
  const initial = createWorktreeHandoffMilestone(transaction, preflight);
  const result: WorktreeHandoffResult = {
    direction: "managedToLocal",
    source: preflight.source,
    target: { ...preflight.target, branch: "task" },
    taskBranch: "task",
    releasedCheckout: { kind: "detached", head: "a".repeat(40) },
    displacedCheckout: { kind: "branch", branch: "main" },
    movedChanges: true,
  };
  const completed = completeWorktreeHandoffMilestone(initial, result, 30);
  expect(completed.status).toBe("completed");
  expect(completed.currentStage).toBe("commitSession");
  expect(completed.completedStages.includes("verifyResult")).toBeTruthy();
  expect(completed.completedStages.includes("commitSession")).toBeTruthy();
  expect(completed.target.branch).toBe("main");

  const failure: WorktreeHandoffFailure = {
    code: "worktree_handoff_apply_target_failed",
    detail: "apply failed",
    stage: "applyTarget",
  };
  const failed = failWorktreeHandoffMilestone(initial, failure, 40, false);
  expect(failed.status).toBe("failed");
  expect(failed.failure).toStrictEqual(failure);
  const recovering = failWorktreeHandoffMilestone(initial, failure, 41, true);
  expect(recovering.status).toBe("recovering");
  const rolledBack = rollbackWorktreeHandoffMilestone(recovering, 42);
  expect(rolledBack.status).toBe("rolledBack");
  expect(rolledBack.failure).toBe(undefined);
  expect(rolledBack.completedAt).toBe(42);
});

test("外部 detached 目标完成后仍保留选择时的名称和 HEAD", () => {
  const detachedPreflight: WorktreeHandoffPreflight = {
    ...preflight,
    target: {
      ...preflight.target,
      path: "/external/B",
      name: "B",
      branch: null,
      head: "c".repeat(40),
      isMain: false,
    },
  };
  const initial = createWorktreeHandoffMilestone(transaction, detachedPreflight);
  const completed = completeWorktreeHandoffMilestone(initial, {
    taskBranch: "task",
    movedChanges: false,
  }, 50);

  expect(completed.target.name).toBe("B");
  expect(completed.target.branch).toBe(undefined);
  expect(completed.target.head).toBe("c".repeat(40));
});
