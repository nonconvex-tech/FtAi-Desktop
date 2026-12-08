import { afterEach, expect, it, vi } from "vitest";
import { createWorkbench } from "@/stores/react/workbench";
import { createWorkspace } from "@/stores/react/workspace";
import { deferred, hostSession } from "./helpers/react-application";
import { workbenchFixture } from "./helpers/react-workbench";
import type { FileViewSnapshot } from "@/services/file-viewer.service";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn());
  vi.unstubAllGlobals();
});
const snapshot = (text: string): FileViewSnapshot => ({
  exists: true,
  isFile: true,
  isDirectory: false,
  text,
  base64: null,
  mimeType: null,
  tooLarge: false,
  sizeBytes: text.length,
});
async function fixture() {
  const f = workbenchFixture(),
    workspace = createWorkspace(
      f.services.foundation.persistence,
      f.services.session,
      (key) => key,
    );
  await workspace.hydrate();
  workspace.applyCatalog({
    ready: true,
    sessions: [hostSession("a"), hostSession("b")],
    sideChats: [],
  });
  const w = createWorkbench(f.workbench, workspace);
  cleanup.push(() => {
    w.dispose();
    workspace.dispose();
  });
  return { ...f, w, workspace };
}
it("文件读取按目标代际交付，换文件、关闭和应用销毁不接受旧结果", async () => {
  const f = await fixture(),
    a = deferred<FileViewSnapshot>(),
    b = deferred<FileViewSnapshot>();
  f.mocks.files.read.mockImplementation((path) =>
    path === "/a" ? a.promise : b.promise,
  );
  const reader = f.w.file(),
    p = reader.load("/a"),
    q = reader.load("/b");
  b.resolve(snapshot("b"));
  await q;
  a.resolve(snapshot("a"));
  await p;
  expect(reader.store.getState()).toMatchObject({
    path: "/b",
    snapshot: { text: "b" },
  });
  const c = deferred<FileViewSnapshot>();
  f.mocks.files.read.mockReturnValue(c.promise);
  const r = reader.load("/c");
  f.w.dispose();
  c.resolve(snapshot("c"));
  await r;
  expect(reader.store.getState().snapshot).toBeNull();
});
it("文档不经过10MB文件读取，文本超限与二进制元信息保持原服务边界", async () => {
  const f = await fixture(),
    reader = f.w.file();
  await reader.load("/a.pdf");
  expect(f.mocks.files.read).not.toHaveBeenCalled();
  expect(reader.store.getState().loading).toBe(false);
  f.mocks.files.read.mockResolvedValue({
    ...snapshot(""),
    text: null,
    tooLarge: true,
    sizeBytes: 12000000,
  });
  await reader.load("/big");
  expect(reader.store.getState().snapshot).toMatchObject({
    tooLarge: true,
    text: null,
  });
});
it("目录加载去重，搜索token逐树隔离，销毁后旧搜索/目录不能写回", async () => {
  const f = await fixture(),
    a = f.w.tree("/repo"),
    b = f.w.tree("/other"),
    dir = deferred<[]>(),
    search = deferred<[]>();
  f.mocks.tree.listDir.mockReturnValue(dir.promise);
  f.mocks.tree.search.mockReturnValue(search.promise);
  const p = a.load(),
    q = a.load();
  expect(f.mocks.tree.listDir).toHaveBeenCalledTimes(1);
  const x = a.search("old");
  await b.search("");
  const oldToken = f.mocks.tree.search.mock.calls[0][2];
  const y = b.search("new");
  expect(f.mocks.tree.search.mock.calls[1][2]).not.toBe(oldToken);
  a.dispose();
  dir.resolve([]);
  search.resolve([]);
  await Promise.all([p, q, x, y]);
  expect(a.store.getState().dirs.size).toBe(0);
  expect(f.mocks.tree.cancelSearch).toHaveBeenCalledWith(oldToken);
});
it("审阅监听只在可见时建立，迟到的watch句柄立即释放", async () => {
  const f = await fixture(),
    wait = deferred<() => Promise<void>>(),
    stop = vi.fn(async () => {});
  f.mocks.watch.watch.mockReturnValue(wait.promise);
  const review = f.w.review({
      sessionId: "a",
      cwd: "/repo",
      project: true,
      scope: "uncommitted",
    }),
    p = review.setVisible(true);
  await vi.waitFor(() => expect(f.mocks.watch.watch).toHaveBeenCalledOnce());
  await review.setVisible(false);
  wait.resolve(stop);
  await p;
  expect(stop).toHaveBeenCalledOnce();
  expect(f.mocks.git.probe).toHaveBeenCalledOnce();
});
it("关闭审阅丢弃分页与差异响应，其他审阅标签保持独立", async () => {
  const f = await fixture(),
    wait = deferred<Awaited<ReturnType<typeof f.workbench.git.comparisonStatusPage>>>();
  f.mocks.git.comparisonStatusPage.mockReturnValue(wait.promise);
  const review = f.w.review({
      sessionId: "a",
      cwd: "/repo",
      project: true,
      scope: "uncommitted",
    }),
    p = review.refresh();
  await vi.waitFor(() => expect(f.mocks.git.comparisonStatusPage).toHaveBeenCalled());
  review.dispose();
  wait.resolve({
    repoRoot: "/repo",
    branch: "main",
    changes: [],
    total: 100,
    nextOffset: 20,
    reference: "HEAD",
  });
  await p;
  expect(review.store.getState().total).toBe(0);
});
it("未跟踪文件不还原、只读提交不还原，同一标签还原操作同步去重", async () => {
  const f = await fixture(),
    wait = deferred<{ message: string }>();
  f.mocks.git.discard.mockReturnValue(wait.promise);
  const review = f.w.review({
    sessionId: "a",
    cwd: "/repo",
    project: true,
    scope: "uncommitted",
  });
  await review.setVisible(true);
  const trackedEntry = {
    path: "src/a.ts",
    code: "M",
    raw: {
      path: "src/a.ts",
      oldPath: null,
      indexStatus: " ",
      worktreeStatus: "M",
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false,
    },
  };
  const p = review.mutate("discard", trackedEntry);
  expect(await review.mutate("discard", trackedEntry)).toBe(false);
  wait.resolve({ message: "ok" });
  expect(await p).toBe(true);
  expect(f.mocks.git.discard).toHaveBeenCalledOnce();
  expect(
    await review.mutate("discard", {
      path: "new",
      code: "?",
      raw: {
        path: "new",
        oldPath: null,
        indexStatus: "?",
        worktreeStatus: "?",
        staged: false,
        unstaged: true,
        untracked: true,
        conflicted: false,
      },
    }),
  ).toBe(false);
  expect(f.mocks.git.discard).toHaveBeenCalledOnce();
  const comparison = f.w.review({
    sessionId: "b",
    cwd: "/repo",
    project: true,
    scope: "commit",
  });
  await comparison.setVisible(true);
  expect(await comparison.mutate("discard", trackedEntry)).toBe(false);
});
it("默认公共目录不能启用Git；固定快照保留原会话和轮次身份", async () => {
  const f = await fixture(),
    review = f.w.review({
      sessionId: "a",
      cwd: "/default",
      project: false,
      scope: "uncommitted",
    });
  await review.refresh();
  expect(f.mocks.git.probe).not.toHaveBeenCalled();
  const summary = {
    sessionId: "a",
    turnId: "a:2",
    seq: 3,
    cwd: "/repo",
    total: 1,
    files: [
      {
        path: "big",
        kind: "update" as const,
        added: 1,
        removed: 0,
        binary: false,
        tooLarge: true,
      },
    ],
  };
  const turn = f.w.review({
    sessionId: "a",
    cwd: "/else",
    project: true,
    scope: "lastTurn",
    summary,
  });
  await turn.refresh();
  await turn.load(turn.store.getState().entries[0]);
  expect(f.mocks.changes.contents).not.toHaveBeenCalled();
  expect(turn.store.getState().contents.get("big")?.texts.kind).toBe(
    "oversized",
  );
  expect(turn.absolute("file")).toBe("/repo/file");
});

it('应用销毁关闭当前文档，打开期间销毁的迟到文档也立即释放',async()=>{
  const f=await fixture(),wait=deferred<import('@/services/document-preview.service').DocumentPreview>(),close=vi.fn();f.mocks.documents.open.mockReturnValue(wait.promise);const p=f.w.document('/a.pdf',new AbortController().signal);f.w.dispose();wait.resolve({kind:'pdf',renderable:true,pages:[],render:vi.fn(),close});await expect(p).rejects.toBeDefined();expect(close).toHaveBeenCalledOnce()
})
it("操作成功留提示、比对空态带原因、diff 失败按路径保留原因，提交与分支读取失败不占错误卡片", async () => {
  const f = await fixture();
  f.mocks.git.comparisonStatusPage.mockResolvedValue({
    repoRoot: "/repo",
    branch: "main",
    changes: [{ path: "src/a.ts", oldPath: null, indexStatus: " ", worktreeStatus: "M", staged: false, unstaged: true, untracked: false, conflicted: false }],
    total: 1,
    nextOffset: null,
    reference: "HEAD",
  });
  const review = f.w.review({ sessionId: "a", cwd: "/repo/sub", project: true, scope: "uncommitted" });
  await review.setVisible(true);
  // Git 路径相对仓库根，cwd 是子目录时按 repoRoot 解析
  expect(review.absolute("src/a.ts")).toBe("/repo/src/a.ts");
  f.mocks.git.discard.mockResolvedValueOnce({ message: "已还原改动" });
  expect(await review.mutate("discard", review.store.getState().entries[0]!)).toBe(true);
  expect(review.store.getState().notice).toBe("已还原改动");
  f.mocks.git.comparisonDiff.mockRejectedValueOnce(new Error("diff 读取失败"));
  await review.load(review.store.getState().entries[0]!);
  expect(review.store.getState().contentErrors.get("src/a.ts")).toBe("diff 读取失败");
  f.mocks.git.comparisonOptions.mockRejectedValueOnce(new Error("boom"));
  await review.references();
  expect(review.store.getState().error).toBe("");
  expect(review.store.getState().references).toBeNull();
  const comparison = f.w.review({ sessionId: "b", cwd: "/repo", project: true, scope: "commit" });
  f.mocks.git.comparisonStatusPage.mockResolvedValueOnce({ repoRoot: "/repo", branch: "main", changes: [], total: 0, nextOffset: null, reference: "", message: "还没有提交" });
  await comparison.refresh();
  expect(comparison.store.getState().emptyReason).toBe("还没有提交");
  review.dispose();
  comparison.dispose();
});
