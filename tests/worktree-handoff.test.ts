import { test, expect } from "vitest";
import {
  createWorktreeHandoffTransaction,
  finalizeWorktreeHandoff,
  worktreeHandoffDirection,
  worktreeHandoffTopology,
} from "@/lib/worktree-handoff.ts";
import type { Session } from "@/types/index.ts";
import type { WorktreeHandoffPreflight } from "@/services/worktree.service.ts";

function session(): Session {
  return {
    id: "session-1",
    projectId: "project-1",
    title: "Handoff",
    messages: [],
    cwd: "/managed/task/packages/app",
    worktree: {
      id: "task",
      path: "/managed/task",
      branch: "task",
      baseBranch: "main",
      projectPath: "/repo",
      activeWorkspace: { kind: "managed" },
      cwd: "/managed/task/packages/app",
      createdAt: 1,
    },
    createdAt: 1,
    updatedAt: 1,
  };
}

function preflight(
  sourcePath = "/managed/task",
  targetPath = "/repo",
): WorktreeHandoffPreflight {
  return {
    ready: true,
    direction: "managedToLocal",
    source: {
      path: sourcePath,
      name: "source",
      branch: "task",
      head: "a".repeat(40),
      isMain: false,
      isManaged: true,
      exists: true,
      dirty: true,
    },
    target: {
      path: targetPath,
      name: "target",
      branch: "main",
      head: "b".repeat(40),
      isMain: true,
      isManaged: false,
      exists: true,
      dirty: false,
    },
    issue: null,
  };
}

test("Handoff 只允许经过绑定 managed 中枢，拒绝两个 Local 直接切换", () => {
  const value = session();
  expect(worktreeHandoffDirection(value, "/repo")).toBe("managedToLocal");
  value.worktree!.activeWorkspace = {
    kind: "local",
    path: "/repo",
    displacedCheckout: { kind: "branch", branch: "main" },
  };
  expect(worktreeHandoffDirection(value, "/managed/task")).toBe("localToManaged");
  expect(worktreeHandoffDirection(value, "/repo-second")).toBe(null);
  expect(worktreeHandoffDirection(value, "/repo")).toBe(null);
});

test("旧字符串工作区在迁移前也按 managed 枚举 Handoff", () => {
  for (const legacy of ["worktree", "base"]) {
    const value = session();
    (value.worktree as unknown as { activeWorkspace: string }).activeWorkspace = legacy;
    expect(worktreeHandoffDirection(value, "/repo")).toBe("managedToLocal");
  }
});

test("写前日志保留相对 cwd 和目标原 checkout，完成后立即切换 activeWorkspace", () => {
  const value = session();
  const transaction = createWorktreeHandoffTransaction({
    id: "handoff-1",
    milestoneMessageId: "message-handoff-1",
    session: value,
    preflight: preflight(),
    startedAt: 10,
  });
  expect(transaction).toBeTruthy();
  expect(transaction.targetCwd).toBe("/repo/packages/app");
  expect(transaction.displacedCheckout).toStrictEqual({ kind: "branch", branch: "main" });
  value.worktree!.handoff = transaction;
  expect(finalizeWorktreeHandoff(value, transaction)).toBe(true);
  expect(value.worktree!.activeWorkspace).toStrictEqual({
    kind: "local",
    path: "/repo",
    cwd: "/repo/packages/app",
    displacedCheckout: { kind: "branch", branch: "main" },
  });
  expect(value.worktree!.handoff).toBe(undefined);
  expect(value.cwd).toBe("/managed/task/packages/app");
});

test("缺失后端日志时只接受任务分支唯一位于 source 或 target", () => {
  const source = preflight();
  expect(worktreeHandoffTopology(source, "task")).toBe("source");
  const target = preflight();
  target.source.branch = null;
  target.target.branch = "task";
  expect(worktreeHandoffTopology(target, "task")).toBe("target");
  target.source.branch = "task";
  expect(worktreeHandoffTopology(target, "task")).toBe("indeterminate");
  target.source.branch = null;
  target.target.exists = false;
  expect(worktreeHandoffTopology(target, "task")).toBe("indeterminate");
});
