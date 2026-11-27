import { afterEach, expect, it, vi } from "vitest";
import { createWorkspace } from "@/stores/react/workspace";
import { createWorktreeSettings } from "@/stores/react/worktree-settings";
import { createImportSettings } from "@/stores/react/import-settings";
import {
  WorktreeError,
  type worktreeService,
} from "@/services/worktree.service";
import type { ImportStatus } from "@/services/import.service";
import {
  applicationFixture,
  channel,
  deferred,
  hostSession,
} from "./helpers/react-application";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn());
  vi.useRealTimers();
});
const tree = (id: string) => ({
  id,
  path: `/managed/${id}`,
  projectPath: "/repo",
  branch: id,
  baseBranch: "main",
  createdAt: 1,
});
async function fixture() {
  const f = applicationFixture(),
    saved: Record<string, unknown> = {};
  f.services.foundation.persistence.get.mockImplementation(
    async (key, fallback) =>
      key in saved ? (saved[key] as typeof fallback) : fallback,
  );
  f.services.foundation.persistence.set.mockImplementation(
    async (key, value) => {
      saved[key] = structuredClone(value);
    },
  );
  const workspace = createWorkspace(
    f.services.foundation.persistence,
    f.services.session,
    (key) => key,
  );
  await workspace.hydrate();
  workspace.applyProjects({ ready: true, projects: [] });
  workspace.applyCatalog({
    ready: true,
    sessions: [hostSession("a"), hostSession("b")],
    sideChats: [],
  });
  cleanup.push(() => workspace.dispose());
  return { ...f, saved, workspace };
}
async function worktreeFixture() {
  const f = await fixture(),
    trace: string[] = [],
    busy = new Set<string>(),
    protectedIds = new Set<string>();
  f.workspace.bindWorktree("a", tree("a"));
  f.workspace.bindWorktree("b", tree("b"));
  await f.workspace.flushLocal();
  const worktree = {
    root: vi.fn(async () => "/managed"),
    listManaged: vi.fn(async () =>
      ["a", "b"].map((id) => ({
        path: `/managed/${id}`,
        projectPath: "/repo",
        branch: id,
        isDirty: false,
        modifiedMs: 1,
      })),
    ),
    snapshotState: vi.fn(async () => ({ status: "available" })),
    snapshot: vi.fn(async () => {
      trace.push("snapshot");
      return { headCommit: "head", snapshotCommit: "snapshot" };
    }),
    remove: vi.fn(async () => {
      trace.push("remove");
    }),
    forceRemoveDir: vi.fn(async () => {}),
  };
  const write = f.services.foundation.persistence.set.getMockImplementation()!;
  f.services.foundation.persistence.set.mockImplementation(
    async (key, value) => {
      if (key === "session:local-state") trace.push("persist");
      await write(key, value);
    },
  );
  const model = createWorktreeSettings(
    {
      worktree: worktree as unknown as typeof worktreeService,
      persistence: f.services.foundation.persistence,
    },
    f.workspace,
    {
      busy: (id) => busy.has(id),
      protected: (id) => protectedIds.has(id),
      t: (key) => key,
    },
  );
  cleanup.push(() => model.dispose());
  await model.connect();
  return { ...f, model, worktree, trace, busy, protectedIds };
}
it("工作树配额先快照和恢复锚点落盘再删除；工作树绑定保留可恢复状态", async () => {
  const f = await worktreeFixture();
  await f.model.preference("keepLimit", 1);
  expect(f.trace).toEqual(["snapshot", "persist", "remove"]);
  expect(f.workspace.getSession("a")?.worktree?.cleanupSnapshot).toMatchObject({
    reason: "quota",
    headCommit: "head",
  });
  expect(f.saved["session:local-state"]).toMatchObject({
    a: { worktree: { cleanupSnapshot: { headCommit: "head" } } },
  });
});
it("插件会话正在用的托管 worktree（没有界面绑定，含子目录）不当成无主的清掉", async () => {
  const f = await fixture();
  // 主动助理这类插件的会话：挂在项目里，宿主报的当前目录在托管 worktree 的子目录
  f.workspace.applyCatalog({
    ready: true,
    sessions: [hostSession("a"), hostSession("b"), hostSession("t", { cwd: "/managed/ticket/src" })],
    sideChats: [],
  });
  const remove = vi.fn(async () => {});
  const model = createWorktreeSettings(
    {
      worktree: {
        root: vi.fn(async () => "/managed"),
        listManaged: vi.fn(async () =>
          // 工单的最旧：不保护时它最先被清
          ["ticket", "stale", "newer"].map((id, index) => ({ path: `/managed/${id}`, projectPath: "/repo", branch: id, isDirty: false, modifiedMs: index + 1 })),
        ),
        snapshotState: vi.fn(async () => ({ status: "available" })),
        snapshot: vi.fn(async () => ({ headCommit: "head", snapshotCommit: "snapshot" })),
        remove,
        forceRemoveDir: vi.fn(async () => {}),
      } as unknown as typeof worktreeService,
      persistence: f.services.foundation.persistence,
    },
    f.workspace,
    { busy: () => false, protected: () => false, t: (key) => key },
  );
  cleanup.push(() => model.dispose());
  await model.connect();
  await model.preference("keepLimit", 1);
  expect(remove.mock.calls.map((call: any[]) => call[0].worktreePath)).toEqual(["/managed/stale"]);
});

it("配额保护运行、置顶、共享、交接及归档撤销窗口", async () => {
  const f = await worktreeFixture();
  f.busy.add("a");
  f.protectedIds.add("b");
  await f.model.preference("keepLimit", 1);
  expect(f.worktree.snapshot).not.toHaveBeenCalled();
  f.busy.clear();
  f.protectedIds.clear();
  f.workspace.applyMetadata("a", { pinned: true });
  f.workspace.bindWorktree("b", tree("a"));
  await f.model.enforce();
  expect(f.worktree.snapshot).not.toHaveBeenCalled();
});
it("恢复锚点落盘失败不删除；删除失败撤回锚点，便于重试", async () => {
  const f = await worktreeFixture(),
    original = f.services.foundation.persistence.set.getMockImplementation()!;
  f.services.foundation.persistence.set
    .mockImplementationOnce(original)
    .mockImplementationOnce(async () => {
      throw new Error("disk");
    });
  await f.model.preference("keepLimit", 1);
  expect(f.worktree.remove).not.toHaveBeenCalled();
  // 另一份正常候选验证删除失败时回滚。
  const g = await worktreeFixture();
  g.worktree.remove.mockRejectedValueOnce(new Error("git failed"));
  await g.model.preference("keepLimit", 1);
  expect(
    g.workspace.getSession("a")?.worktree?.cleanupSnapshot,
  ).toBeUndefined();
});
it("快照等待期间运行状态改变，或销毁，不再开始删除", async () => {
  const f = await worktreeFixture(),
    pending = deferred<{ headCommit: string; snapshotCommit: string }>();
  f.worktree.snapshot.mockReturnValueOnce(pending.promise);
  const action = f.model.preference("keepLimit", 1);
  while (!f.worktree.snapshot.mock.calls.length) await Promise.resolve();
  f.busy.add("a");
  pending.resolve({ headCommit: "head", snapshotCommit: "snapshot" });
  await action;
  expect(f.worktree.remove).not.toHaveBeenCalled();
});
it("手动删除脏工作树先确认，失败保留绑定，成功才清理并留下里程碑", async () => {
  const f = await worktreeFixture(),
    item = (await f.worktree.listManaged())[0];
  f.worktree.remove.mockRejectedValueOnce(
    new WorktreeError("ftai-worktree/dirty", "dirty"),
  );
  expect(await f.model.remove(item)).toBe(false);
  expect(f.model.store.getState().confirm?.orphan).toBe(false);
  expect(f.workspace.getSession("a")?.worktree).toBeTruthy();
  expect(await f.model.remove(item, true)).toBe(true);
  expect(f.workspace.getSession("a")?.worktree).toBeUndefined();
  expect(f.workspace.messages.get("a").at(-1)?.content).toContain(
    "worktree.cleanedCardTitle",
  );
});
const finished: ImportStatus = {
  state: "finished",
  steps: [
    { kind: "session", total: 1, done: 1, imported: 1, skipped: 0, failed: 0 },
  ],
};
it("导入只填空字段，持久化先于目录刷新，重复一轮不复活清空的旧草稿", async () => {
  const f = await fixture(),
    status = channel<[ImportStatus]>("import", []),
    order: string[] = [];
  f.workspace.updateLocal("a", { draft: "new draft" });
  const importer = {
    onStatus: status.subscribe,
    localStates: vi.fn(async () => ({
      sessions: {
        a: { draft: "old draft" },
        b: { draft: "imported", worktree: tree("bad") },
      },
      pinnedProjectIds: ["old-project"],
    })),
    report: vi.fn(async () => ({ status: finished, items: [], legacy: {} })),
    rerun: vi.fn(async () => {}),
    importerActive: vi.fn(async () => true),
  };
  const model = createImportSettings(
    {
      importer,
      persistence: f.services.foundation.persistence,
      refresh: async () => {
        order.push("refresh");
        expect(f.saved["session:local-state"]).toMatchObject({
          b: { draft: "imported" },
        });
      },
    },
    f.workspace,
  );
  cleanup.push(() => model.dispose());
  await model.connect();
  status.emit(finished);
  await model.settled();
  expect(f.workspace.drafts.get("a").draft).toBe("new draft");
  expect(f.workspace.drafts.get("b").draft).toBe("imported");
  expect(f.workspace.getSession("b")?.worktree).toBeUndefined();
  expect(order).toEqual(["refresh"]);
  f.workspace.updateLocal("b", { draft: "" });
  status.emit({ state: "running", steps: [] });
  status.emit(finished);
  await model.settled();
  expect(f.workspace.drafts.get("b").draft).toBe("");
  expect(model.banner()?.mode).toBe("finished");
  await model.dismiss();
  expect(model.banner()).toBeNull();
});
it("导入报告换代丢弃旧结果，启动就绪检查和订阅随应用销毁清理", async () => {
  const f = await fixture(),
    status = channel<[ImportStatus]>("import", []),
    report = deferred<never>();
  const importer = {
    onStatus: status.subscribe,
    localStates: vi.fn(async () => ({ sessions: {}, pinnedProjectIds: [] })),
    report: vi.fn(() => report.promise),
    rerun: vi.fn(async () => {}),
    importerActive: vi.fn(async () => false),
  };
  const model = createImportSettings(
    {
      importer,
      persistence: f.services.foundation.persistence,
      refresh: async () => {},
    },
    f.workspace,
  );
  await model.connect();
  status.emit(finished);
  while (!importer.report.mock.calls.length) await Promise.resolve();
  status.emit({ state: "running", steps: [] });
  report.resolve({ status: finished, items: [], legacy: {} } as never);
  await model.settled();
  expect(model.store.getState().report).toBeNull();
  model.dispose();
  expect(status.handlers.size).toBe(0);
  const before = model.store.getState();
  status.stale[0](finished);
  expect(model.store.getState()).toBe(before);
});

it("孤立工作树删除前重新列出，主仓库已恢复就不强删目录", async () => {
  const f = await worktreeFixture(),
    orphan = {
      path: "/orphan",
      projectPath: null,
      branch: "HEAD",
      isDirty: true,
      modifiedMs: 1,
    };
  f.worktree.listManaged.mockResolvedValueOnce([
    { ...orphan, projectPath: "/restored" },
  ] as never);
  const calls = f.worktree.listManaged.mock.calls.length;
  expect(await f.model.remove(orphan as never, true)).toBe(false);
  // 确实走到了删除前的重新列出
  expect(f.worktree.listManaged).toHaveBeenCalledTimes(calls + 1);
  expect(f.worktree.forceRemoveDir).not.toHaveBeenCalled();
  expect(f.worktree.remove).not.toHaveBeenCalled();
});
it("手动删除等待目录刷新期间宿主开始运行，复核后保留工作树", async () => {
  const f = await worktreeFixture(),
    listed = await f.worktree.listManaged(),
    pending = deferred<typeof listed>();
  f.worktree.listManaged.mockReturnValueOnce(pending.promise);
  const action = f.model.remove(listed[0], true);
  f.busy.add("a");
  pending.resolve(listed);
  expect(await action).toBe(false);
  expect(f.worktree.remove).not.toHaveBeenCalled();
  expect(f.workspace.getSession("a")?.worktree).toBeTruthy();
});
