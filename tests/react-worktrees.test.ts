import { afterEach, expect, it, vi } from "vitest";
import { createWorktrees } from "@/stores/react/worktrees";
import { createWorkspace } from "@/stores/react/workspace";
import {
  WorktreeError,
  type WorktreeHandoffPreflight,
  type WorktreeHandoffResult,
} from "@/services/worktree.service";
import {
  applicationFixture,
  deferred,
  hostSession,
} from "./helpers/react-application";
import { createWorktreeHandoffTransaction } from "@/lib/worktree-handoff";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const cleanup: (() => void)[] = [];
afterEach(() =>
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn()),
);
const tree = {
  id: "task",
  path: "/managed/task",
  projectPath: "/repo",
  branch: "task",
  baseBranch: "main",
  activeWorkspace: { kind: "managed" as const },
  createdAt: 1,
};
function preflight(ready = true): WorktreeHandoffPreflight {
  return {
    ready,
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
    issue: ready
      ? null
      : { code: "target-dirty", path: "/repo", detail: "dirty" },
  };
}
function result(): WorktreeHandoffResult {
  const p = preflight();
  return {
    ...p,
    taskBranch: "task",
    releasedCheckout: { kind: "branch", branch: "task" },
    displacedCheckout: { kind: "branch", branch: "main" },
    movedChanges: true,
  };
}
async function fixture() {
  const f = applicationFixture(),
    workspace = createWorkspace(
      f.services.foundation.persistence,
      f.services.session,
      (key) => key,
    );
  await workspace.hydrate();
  workspace.applyProjects({
    ready: true,
    projects: [
      {
        id: "repo",
        name: "Repo",
        folderPath: "/repo",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  });
  workspace.applyCatalog({
    ready: true,
    sessions: [hostSession("a", { projectId: "repo" }), hostSession("b")],
    sideChats: [],
  });
  workspace.bindWorktree("a", tree);
  await workspace.flushLocal();
  const service = {
      ...f.services.sending.worktree,
      handoffTargets: vi.fn(async () => ({
        source: preflight().source,
        sourceIssue: null,
        targets: [
          { workspace: preflight().target, available: true, issue: null },
        ],
      })),
      handoffPreflight: vi.fn(async () => preflight()),
      handoffExecute: vi.fn(async () => result()),
      handoffAcknowledge: vi.fn(async () => {}),
      handoffPrune: vi.fn(async () => {}),
      handoffRecover: vi.fn(async () => ({ status: "missing" as const })),
      listManaged: vi.fn(async () => []),
      forceRemoveDir: vi.fn(async () => {}),
      eligibility: vi.fn(),
    },
    chat = { switchWorkingDirectory: vi.fn(async () => {}) },
    git = { comparisonOptions: vi.fn() },
    host = {
      ready: () => true,
      busy: vi.fn(() => false),
      t: (key: string) => key,
      onWorktreeCreated: vi.fn(),
      onHandoff: vi.fn(),
    };
  const w = createWorktrees(
    workspace,
    {
      worktree: service as unknown as Parameters<
        typeof createWorktrees
      >[1]["worktree"],
      git,
      chat,
    },
    host,
  );
  cleanup.push(() => {
    w.dispose();
    workspace.dispose();
  });
  return { ...f, workspace, w, service, chat, host };
}
function status(f: Awaited<ReturnType<typeof fixture>>) {
  const note = f.workspace.messages
    .get("a")
    .find(
      (m) => m.systemNote?.kind === "worktreeHandoff",
    )?.systemNote;
  return note?.kind === "worktreeHandoff" ? note.handoff.status : undefined;
}
it("先持久化意图再动Git，发送占用同步生效；完成绑定落盘后才ack和对齐宿主cwd", async () => {
  const f = await fixture(),
    order: string[] = [];
  vi.spyOn(f.workspace, "flushLocal").mockImplementation(async () => {
    order.push("persist");
  });
  f.service.handoffExecute.mockImplementation(async () => {
    order.push("execute");
    expect(f.workspace.getSession("a")?.worktree?.handoff).toBeTruthy();
    expect(f.workspace.store.getState().operatingSessionIds.has("a")).toBe(
      true,
    );
    return result();
  });
  f.service.handoffAcknowledge.mockImplementation(async () => {
    order.push("ack");
  });
  f.chat.switchWorkingDirectory.mockImplementation(async () => {
    order.push("cwd");
  });
  const p = f.w.handoff("a", "/repo");
  expect(f.workspace.store.getState().operatingSessionIds.has("a")).toBe(true);
  expect(await f.w.handoff("a", "/repo")).toBe(false);
  expect(await p).toBe(true);
  expect(order).toEqual(["persist", "execute", "persist", "ack", "cwd"]);
  expect(f.workspace.getSession("a")?.worktree?.activeWorkspace).toMatchObject({
    kind: "local",
    path: "/repo",
  });
  expect(f.workspace.getSession("a")?.worktree?.handoff).toBeUndefined();
  expect(status(f)).toBe("completed");
  expect(f.host.onHandoff).toHaveBeenCalledExactlyOnceWith("managedToLocal");
});
it("写前保存失败不执行且撤销内存marker和里程碑，保留其他会话与草稿", async () => {
  const f = await fixture();
  f.workspace.updateLocal("a", { draft: "keep" });
  vi.spyOn(f.workspace, "flushLocal").mockRejectedValueOnce(new Error("disk"));
  expect(await f.w.handoff("a", "/repo")).toBe(false);
  expect(f.service.handoffExecute).not.toHaveBeenCalled();
  expect(f.workspace.getSession("a")?.worktree).toEqual(tree);
  expect(f.workspace.drafts.get("a").draft).toBe("keep");
  expect(f.workspace.messages.get("a")).toHaveLength(0);
  expect(f.workspace.getSession("b")).toBeTruthy();
});
it("权威预检拒绝不执行事务；已确认安全回滚才解除marker", async () => {
  const f = await fixture();
  f.service.handoffPreflight.mockResolvedValueOnce(preflight(false));
  expect(await f.w.handoff("a", "/repo")).toBe(false);
  expect(status(f)).toBe("failed");
  expect(f.service.handoffExecute).not.toHaveBeenCalled();
  f.service.handoffExecute.mockRejectedValueOnce(
    new WorktreeError(
      "failed",
      "failed",
      "failed",
      "applyTarget",
      undefined,
      undefined,
      undefined,
      { attempted: true, succeeded: true, errors: [] },
    ),
  );
  expect(await f.w.handoff("a", "/repo")).toBe(false);
  expect(f.workspace.getSession("a")?.worktree?.handoff).toBeUndefined();
  expect(status(f)).toBe("failed");
  expect(f.host.onHandoff).not.toHaveBeenCalled();
});
it("从标题栏给已有对话建工作树：绑定落盘后报一次创建，复制失败不报", async () => {
  const f = await fixture();
  f.workspace.applyCatalog({
    ready: true,
    sessions: [hostSession("a", { projectId: "repo" }), hostSession("c", { projectId: "repo" }), hostSession("d", { projectId: "repo" })],
    sideChats: [],
  });
  const created = {
    status: "created" as const, worktreeId: "feat", worktreePath: "/managed/feat", branch: "feat", baseBranch: "main",
    projectPath: "/repo", copiedFiles: 0, headCommit: "c".repeat(40), copiedPaths: [], copyFailures: [],
  };
  f.service.create
    .mockResolvedValueOnce({ ...created, status: "copyFailed", copyFailures: [{ kind: "file", path: ".env", detail: "denied" }] })
    .mockResolvedValueOnce(created);
  expect(await f.w.create("c", "main", false, "feat")).toBe(false);
  expect(f.workspace.getSession("c")?.worktreeCreationFailure?.phase).toBe("copy");
  expect(f.host.onWorktreeCreated).not.toHaveBeenCalled();
  expect(await f.w.create("d", "main", false, "feat")).toBe(true);
  expect(f.host.onWorktreeCreated).toHaveBeenCalledOnce();
});
it("transport未知或提交绑定保存失败保留意图，恢复从目标事实收敛且不重复执行", async () => {
  const f = await fixture();
  f.service.handoffExecute.mockRejectedValueOnce(new Error("transport"));
  expect(await f.w.handoff("a", "/repo")).toBe(false);
  const tx = f.workspace.getSession("a")?.worktree?.handoff;
  expect(tx?.failure).toBeTruthy();
  expect(status(f)).toBe("recovering");
  expect(f.service.handoffAcknowledge).not.toHaveBeenCalled();
  f.service.handoffRecover.mockResolvedValueOnce({
    status: "completed",
    result: result(),
  } as never);
  expect(await f.w.recover("a")).toBe(true);
  expect(f.workspace.getSession("a")?.worktree?.handoff).toBeUndefined();
  expect(f.service.handoffExecute).toHaveBeenCalledTimes(1);
  expect(status(f)).toBe("completed");
});
it("恢复落盘失败恢复原阻断，拓扑不明确不能猜；成功后不丢新草稿", async () => {
  const f = await fixture(),
    tx = createWorktreeHandoffTransaction({
      id: "tx",
      milestoneMessageId: "milestone",
      session: f.workspace.getSession("a")!,
      preflight: preflight(),
      startedAt: 1,
    })!;
  f.workspace.bindWorktree("a", { ...tree, handoff: tx });
  f.service.handoffRecover.mockResolvedValueOnce({
    status: "completed",
    result: result(),
  } as never);
  vi.spyOn(f.workspace, "flushLocal").mockRejectedValueOnce(new Error("disk"));
  expect(await f.w.recover("a")).toBe(false);
  expect(f.workspace.getSession("a")?.worktree?.handoff?.id).toBe("tx");
  expect(f.workspace.getSession("a")?.worktree?.activeWorkspace).toEqual({
    kind: "managed",
  });
  const base = preflight(),
    both = { ...base, target: { ...base.target, branch: "task" } };
  f.service.handoffPreflight.mockResolvedValueOnce(both);
  expect(await f.w.recover("a")).toBe(false);
  expect(f.workspace.getSession("a")?.worktree?.handoff).toBeTruthy();
  f.workspace.updateLocal("a", { draft: "new draft" });
  f.service.handoffRecover.mockResolvedValueOnce({
    status: "rolledBack",
  } as never);
  expect(await f.w.recover("a")).toBe(true);
  expect(f.workspace.drafts.get("a").draft).toBe("new draft");
  expect(status(f)).toBe("rolledBack");
});
it("销毁后执行迟到不改绑定、不ack；本机写前记录继续留给下次启动恢复", async () => {
  const f = await fixture(),
    wait = deferred<WorktreeHandoffResult>();
  f.service.handoffExecute.mockReturnValueOnce(wait.promise);
  const p = f.w.handoff("a", "/repo");
  await vi.waitFor(() =>
    expect(f.service.handoffExecute).toHaveBeenCalledOnce(),
  );
  const before = structuredClone(f.workspace.getSession("a")?.worktree);
  f.w.dispose();
  wait.resolve(result());
  expect(await p).toBe(false);
  expect(f.workspace.getSession("a")?.worktree).toEqual(before);
  expect(f.service.handoffAcknowledge).not.toHaveBeenCalled();
});
it("孤立提示仅对无活跃会话且主库不可达的目录", async () => {
  const f = await fixture();
  f.service.listManaged.mockResolvedValue([
    {
      path: "/managed/task",
      projectPath: null,
      branch: "task",
      isDirty: true,
      modifiedMs: 1,
    },
    {
      path: "/orphan",
      projectPath: null,
      branch: "HEAD",
      isDirty: true,
      modifiedMs: 1,
    },
  ] as never);
  await f.w.refreshOrphans(true);
  expect(f.w.store.getState().orphans.map((x) => x.path)).toEqual(["/orphan"]);
  f.w.dismissOrphans();
  expect(f.w.store.getState().orphanNotice).toBe(false);
});
