import { test, expect } from "vitest";
import {
  isPathWithin,
  normalizeWorktreeActiveWorkspace,
  remapWorktreeCwd,
  resolveSessionWorkspace,
  setManagedWorktreeRoot,
} from "@/lib/workspace.ts";
import type { Session } from "@/types/index.ts";

function worktreeSession(cwd?: string): Session {
  return {
    id: "session-1",
    projectId: "project-1",
    title: "Worktree",
    messages: [],
    cwd,
    worktree: {
      id: "repo-a0c7beef",
      path: "/managed/repo-a0c7beef",
      branch: "repo-a0c7beef",
      baseBranch: "main",
      projectPath: "/repo",
      createdAt: 1,
    },
    createdAt: 1,
    updatedAt: 1,
    webSearchEnabled: true,
  };
}

test("工作树会话保留 thread 绑定的嵌套 cwd", () => {
  const session = worktreeSession("/managed/repo-a0c7beef/packages/app");
  expect(resolveSessionWorkspace(session, [])).toStrictEqual({
    cwd: "/managed/repo-a0c7beef/packages/app",
    isProjectWorkspace: true,
  });
});

test("Side Chat 始终使用 fork 时冻结的 cwd，不按项目重新解析", () => {
  const session = worktreeSession("/managed/repo-a0c7beef/packages/app");
  session.ephemeralKind = "sideChat";
  session.worktree = undefined;
  expect(resolveSessionWorkspace(session, [{
    id: "project-1",
    name: "Project",
    folderPath: "/repo-main",
    createdAt: 1,
    updatedAt: 1,
  }])).toStrictEqual({
    cwd: "/managed/repo-a0c7beef/packages/app",
    isProjectWorkspace: true,
  });
});

test("普通新聊天按项目共享主工作区，不继承来源工作树 cwd", () => {
  const session = worktreeSession("/managed/source-task/packages/app");
  session.worktree = undefined;
  session.cwd = undefined;
  expect(resolveSessionWorkspace(session, [{
    id: "project-1",
    name: "Project",
    folderPath: "/repo-main",
    createdAt: 1,
    updatedAt: 1,
  }])).toStrictEqual({ cwd: "/repo-main", isProjectWorkspace: true });
});

test("插件建在项目里、换到托管 worktree 的会话（没有界面绑定）沿用宿主的当前目录；别处的目录照旧回到项目", () => {
  const project = [{ id: "project-1", name: "Project", folderPath: "/repo-main", createdAt: 1, updatedAt: 1 }];
  const session = worktreeSession("/managed/superagent-t1/src");
  session.worktree = undefined;
  try {
    // 根目录还没读到：照旧按项目
    expect(resolveSessionWorkspace(session, project).cwd).toBe("/repo-main");
    setManagedWorktreeRoot("/managed");
    expect(resolveSessionWorkspace(session, project)).toStrictEqual({ cwd: "/managed/superagent-t1/src", isProjectWorkspace: true });
    session.cwd = "/elsewhere";
    expect(resolveSessionWorkspace(session, project).cwd).toBe("/repo-main");
    // 项目不在时不算项目工作区
    session.cwd = "/managed/superagent-t1";
    expect(resolveSessionWorkspace(session, []).isProjectWorkspace).toBe(false);
  } finally {
    setManagedWorktreeRoot("");
  }
});

test("缺失或越界 cwd 回退到工作树根目录", () => {
  expect(resolveSessionWorkspace(worktreeSession(), []).cwd).toBe("/managed/repo-a0c7beef");
  expect(resolveSessionWorkspace(worktreeSession("/managed/repo-a0c7beef-other"), []).cwd).toBe("/managed/repo-a0c7beef");
  expect(resolveSessionWorkspace(worktreeSession("/managed/repo-a0c7beef/../outside"), []).cwd).toBe("/managed/repo-a0c7beef");
  expect(resolveSessionWorkspace(worktreeSession("/managed/repo-a0c7beef/packages/../app"), []).cwd).toBe("/managed/repo-a0c7beef");
});

test("路径边界兼容 Windows 分隔符与盘符大小写", () => {
  expect(isPathWithin("C:\\Worktrees\\Repo", "c:/worktrees/repo/src")).toBe(true);
  expect(isPathWithin("C:\\Worktrees\\Repo", "C:\\Worktrees\\Repo2")).toBe(false);
  expect(isPathWithin("C:", "C:")).toBe(false);
});

test("独立记忆的工作树 cwd 优先于会话当前 cwd", () => {
  const session = worktreeSession("/repo");
  session.worktree!.cwd = "/managed/repo-a0c7beef/packages/app";
  expect(resolveSessionWorkspace(session, [])).toStrictEqual({
    cwd: "/managed/repo-a0c7beef/packages/app",
    isProjectWorkspace: true,
  });
});

test("Handoff 到 Local 后使用目标 worktree 根目录，同时保留托管绑定", () => {
  const session = worktreeSession("/managed/repo-a0c7beef/packages/app");
  session.worktree!.activeWorkspace = {
    kind: "local",
    path: "/repo-local-b",
    displacedCheckout: { kind: "branch", branch: "main" },
  };
  expect(resolveSessionWorkspace(session, [])).toStrictEqual({
    cwd: "/repo-local-b",
    isProjectWorkspace: true,
  });
  expect(session.worktree!.path).toBe("/managed/repo-a0c7beef");
  expect(session.worktree!.cwd).toBe(undefined);
});

test("Handoff 在工作树之间保留相对 cwd，并拒绝把越界 cwd 带到目标", () => {
  expect(remapWorktreeCwd(
      "/managed/repo-a0c7beef",
      "/repo-local-b",
      "/managed/repo-a0c7beef/packages/app",
    )).toBe("/repo-local-b/packages/app");
  expect(remapWorktreeCwd("/managed/repo-a0c7beef", "/repo-local-b", "/another/project")).toBe("/repo-local-b");
  expect(remapWorktreeCwd("C:\\Managed\\Project", "D:\\Local\\Project", "c:\\managed\\project\\src")).toBe("D:\\Local\\Project\\src");
});

test("Local activeWorkspace 的相对 cwd 立即成为会话工作目录", () => {
  const session = worktreeSession();
  session.worktree!.activeWorkspace = {
    kind: "local",
    path: "/repo-local-b",
    cwd: "/repo-local-b/packages/app",
    displacedCheckout: { kind: "branch", branch: "main" },
  };
  expect(resolveSessionWorkspace(session, [])).toStrictEqual({
    cwd: "/repo-local-b/packages/app",
    isProjectWorkspace: true,
  });
});

test("旧字符串 activeWorkspace 安全迁移为 managed", () => {
  expect(normalizeWorktreeActiveWorkspace("worktree")).toStrictEqual({ kind: "managed" });
  expect(normalizeWorktreeActiveWorkspace("base")).toStrictEqual({ kind: "managed" });
  expect(normalizeWorktreeActiveWorkspace(undefined)).toStrictEqual({ kind: "managed" });
});

test("新式 Local 仅在 checkout 事实完整时保留", () => {
  const local = {
    kind: "local" as const,
    path: "/repo-local-b",
    cwd: "/repo-local-b/packages/app",
    displacedCheckout: { kind: "branch" as const, branch: "main" },
  };
  expect(normalizeWorktreeActiveWorkspace(local)).toBe(local);
  expect(normalizeWorktreeActiveWorkspace({ kind: "local", path: "/repo-local-b" })).toStrictEqual({ kind: "managed" });
});
