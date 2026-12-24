import { expect, it, vi } from "vitest";
import { changedInRepository, createReview, type ReviewContext } from "@/stores/react/review";
import { createCommentDrafts } from "@/stores/react/comment-drafts";
import { rerunnable } from "@/lib/rerun";
import { deferred } from "./helpers/react-application";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

type Gate = { promise: Promise<void>; open(): void };
function gate(): Gate {
  const wait = deferred<void>();
  return { promise: wait.promise, open: () => wait.resolve() };
}

/** 内存里的仓库：`disk` 是改动文件的当前内容。读取与监听在关着的闸门前等，由用例放行。 */
function fixture(names: string[], context: Partial<ReviewContext> = {}) {
  const disk = new Map(names.map((name) => [name, "v1"])),
    gates: { list?: Gate; diff?: Gate; probe?: Gate; watch?: Gate } = {},
    listeners = new Set<(paths: string[]) => void>();
  let failure = "";
  const side = (text: string) => ({ exists: true, text, base64: null, mimeType: null, tooLarge: false });
  const git = {
    async probe() {
      await gates.probe?.promise;
      return { available: true, canInitialize: false, repoRoot: "/repo", watchPaths: ["/repo"], reason: null, reasonCode: null };
    },
    async comparisonStatusPage(_cwd: string, _scope: string, _ref: unknown, offset: number, limit: number) {
      const all = [...disk.keys()].map((path) => ({ path, oldPath: null, status: "M" }));
      await gates.list?.promise;
      const end = offset + limit;
      return { repoRoot: "/repo", branch: "main", reference: "HEAD", message: null, changes: all.slice(offset, end), total: all.length, nextOffset: end < all.length ? end : null };
    },
    async comparisonDiff(_cwd: string, path: string, _scope: string, _ref: unknown, _old: unknown, hideWhitespace: boolean) {
      const text = disk.get(path) ?? "",
        failed = failure;
      await gates.diff?.promise;
      if (failed) throw new Error(failed);
      return `@@ -1 +1 @@${hideWhitespace ? "" : " 含空白"}\n-old\n+${text}\n`;
    },
    fileVersions: async (_cwd: string, path: string) => ({ old: side("old"), new: side(disk.get(path) ?? "") }),
    patch: vi.fn(),
    initialize: vi.fn(async () => ({ message: "已初始化" })),
    discard: vi.fn(async (_cwd: string, path: string) => {
      disk.delete(path);
      return { message: "已还原" };
    }),
  };
  const watch = {
    async watch(_targets: unknown, onChange: (paths: string[]) => void) {
      await gates.watch?.promise;
      listeners.add(onChange);
      return () => void listeners.delete(onChange);
    },
  };
  const changes = { contents: vi.fn(), preview: vi.fn() };
  const drafts = createCommentDrafts().within("范围");
  const review = createReview(
    { git, changes, watch } as never,
    { cwd: "/repo", scope: "uncommitted", ...context },
    drafts,
    { showWhitespace: false },
  );
  return {
    review, drafts, disk, gates, git, changes, listeners,
    fail(message: string) { failure = message; },
    write(path: string, text: string) {
      disk.set(path, text);
      for (const listener of listeners) listener([`/repo/${path}`]);
    },
    paths: () => review.store.getState().entries.map((entry) => entry.path),
    /** 界面看到的新内容；没有内容时是失败原因，都没有是 undefined（界面显示正在读取）。 */
    shown(path: string) {
      const file = review.store.getState().files.get(path);
      return file?.error || (file?.contents?.texts.kind === "text" ? file.contents.texts.after : undefined);
    },
    /** 等已经发出的读取走完；这里都是微任务，不主动触发新的读取。 */
    settled: () => new Promise<void>((resolve) => void setImmediate(resolve)),
  };
}

it("读差异途中文件又变了：不会停在没有内容，最后是最新的", async () => {
  const f = fixture(["src/a.ts", "src/b.ts"]);
  f.review.setVisible(true);
  await f.settled();
  const slow = (f.gates.diff = gate());
  f.review.want("src/a.ts");
  f.review.want("src/b.ts");
  await f.settled();
  f.write("src/a.ts", "v2");
  await f.settled();
  f.gates.diff = undefined;
  slow.open();
  await f.settled();
  expect([f.shown("src/a.ts"), f.shown("src/b.ts")]).toEqual(["v2", "v1"]);
});

it("读取失败保留之前的内容，文件再变化时重读并恢复", async () => {
  const f = fixture(["src/a.ts", "src/b.ts"]);
  f.review.setVisible(true);
  f.review.want("src/a.ts");
  await f.settled();
  f.fail("读不出来");
  f.write("src/a.ts", "v2");
  await f.settled();
  expect(f.shown("src/a.ts")).toBe("读不出来");
  expect(f.review.store.getState().files.get("src/a.ts")?.contents).toBeDefined();
  f.fail("");
  // 别的文件变化也会重试失败的
  f.write("src/b.ts", "v2");
  await f.settled();
  expect(f.shown("src/a.ts")).toBe("v2");
});

it("首次读取途中隐藏又显示，之后仍跟着磁盘变化", async () => {
  const f = fixture(["src/a.ts"]);
  const slow = (f.gates.probe = gate());
  f.review.want("src/a.ts");
  f.review.setVisible(true);
  await f.settled();
  f.review.setVisible(false);
  f.review.setVisible(true);
  f.gates.probe = undefined;
  slow.open();
  await f.settled();
  f.write("src/a.ts", "v2");
  await f.settled();
  expect(f.shown("src/a.ts")).toBe("v2");
});

it("监听就位前的变化在就位后补上，隐藏时停止监听", async () => {
  const f = fixture(["src/a.ts"]);
  const slow = (f.gates.watch = gate());
  f.review.want("src/a.ts");
  f.review.setVisible(true);
  await f.settled();
  expect(f.shown("src/a.ts")).toBe("v1");
  f.disk.set("src/a.ts", "v2");
  slow.open();
  await f.settled();
  expect(f.shown("src/a.ts")).toBe("v2");
  f.review.setVisible(false);
  expect(f.listeners.size).toBe(0);
});

it("隐藏期间才就位的监听立即释放", async () => {
  const f = fixture(["src/a.ts"]);
  const slow = (f.gates.watch = gate());
  f.review.setVisible(true);
  await f.settled();
  f.review.setVisible(false);
  slow.open();
  await f.settled();
  expect(f.listeners.size).toBe(0);
});

it("刷新后列表仍是全部文件，没变的文件沿用原来的对象", async () => {
  const f = fixture(Array.from({ length: 75 }, (_, i) => `f${i}.ts`));
  f.review.setVisible(true);
  f.review.want("f0.ts");
  f.review.want("f60.ts");
  await f.settled();
  const { entries, files } = f.review.store.getState();
  f.write("f0.ts", "v2");
  await f.settled();
  const after = f.review.store.getState();
  expect(after.entries).toBe(entries);
  expect(after.entries).toHaveLength(75);
  expect(after.files.get("f60.ts")).toBe(files.get("f60.ts"));
  expect(f.shown("f0.ts")).toBe("v2");
});

it("文件极多时分页接着读，刷新不丢已经读到的页", async () => {
  const f = fixture(Array.from({ length: 450 }, (_, i) => `f${i}.ts`));
  f.review.setVisible(true);
  await f.settled();
  expect(f.review.store.getState()).toMatchObject({ total: 450, complete: false });
  await f.review.more();
  const read = f.paths().length;
  f.write("f0.ts", "v2");
  await f.settled();
  expect(f.paths()).toHaveLength(read);
  await f.review.more();
  expect(f.paths()).toHaveLength(450);
  expect(f.review.store.getState().complete).toBe(true);
});

it("移出列表的文件丢掉内容，再出现时重新读", async () => {
  const f = fixture(["a.ts", "b.ts"]);
  f.review.setVisible(true);
  const leave = f.review.want("a.ts");
  await f.settled();
  leave();
  f.disk.delete("a.ts");
  f.write("b.ts", "v2");
  await f.settled();
  expect(f.paths()).toEqual(["b.ts"]);
  expect(f.review.store.getState().files.has("a.ts")).toBe(false);
  f.write("a.ts", "v3");
  f.review.want("a.ts");
  await f.settled();
  expect(f.shown("a.ts")).toBe("v3");
});

it("还原失败的原因在随后的刷新后还在；成功时留下提示，文件移出列表", async () => {
  const f = fixture(["a.ts"]);
  f.review.setVisible(true);
  await f.settled();
  const [entry] = f.review.store.getState().entries;
  f.git.discard.mockRejectedValueOnce(new Error("文件被占用"));
  expect(await f.review.mutate("discard", entry)).toBe(false);
  expect(f.review.store.getState().outcome).toEqual({ ok: false, message: "文件被占用" });
  expect(await f.review.mutate("discard", entry)).toBe(true);
  expect(f.review.store.getState().outcome).toEqual({ ok: true, message: "已还原" });
  expect(f.paths()).toEqual([]);
});

it("不还原新增的文件与提交里的文件，同时只做一个操作", async () => {
  const f = fixture(["a.ts"]);
  f.review.setVisible(true);
  await f.settled();
  expect(await f.review.mutate("discard", { path: "new.ts", code: "A" })).toBe(false);
  const both = await Promise.all([
    f.review.mutate("discard", { path: "a.ts", code: "M" }),
    f.review.mutate("discard", { path: "a.ts", code: "M" }),
  ]);
  expect(both).toEqual([true, false]);
  const commit = fixture(["a.ts"], { scope: "commit" });
  commit.review.setVisible(true);
  await commit.settled();
  expect(await commit.review.mutate("discard", { path: "a.ts", code: "M" })).toBe(false);
});

it("上一轮更改直接来自记录，超限的文件不读内容，路径相对那一轮的工作目录", async () => {
  const file = { path: "big", kind: "update" as const, added: 1, removed: 0, binary: false, tooLarge: true };
  const f = fixture([], {
    cwd: "/else",
    scope: "lastTurn",
    summary: { sessionId: "a", turnId: "a:2", seq: 3, recordedAt: 0, cwd: "/repo", total: 1, files: [file] },
  });
  expect(f.review.store.getState()).toMatchObject({ total: 1, complete: true, loading: false });
  f.review.setVisible(true);
  f.review.want("big");
  await f.settled();
  expect(f.changes.contents).not.toHaveBeenCalled();
  expect(f.review.store.getState().files.get("big")?.contents?.texts.kind).toBe("oversized");
  expect(f.review.absolute("file")).toBe("/repo/file");
});

it("没有可比对象时带上原因", async () => {
  const f = fixture([], { scope: "commit" });
  const page = f.git.comparisonStatusPage;
  f.git.comparisonStatusPage = async (...args) => ({ ...(await page(...args)), message: "还没有提交" as never });
  f.review.setVisible(true);
  await f.settled();
  expect(f.review.store.getState()).toMatchObject({ emptyReason: "还没有提交", error: "" });
});

it("已查看只在这个文件自己变了时取消，收起着也算；取消后不自动展开", async () => {
  const f = fixture(["a.ts", "b.ts", "c.ts"]);
  f.review.setVisible(true);
  await f.settled();
  f.review.toggleViewed("a.ts");
  f.review.toggleViewed("b.ts");
  await f.settled();
  const viewed = () => [...f.review.store.getState().viewed];
  f.write("c.ts", "v2");
  f.write("a.ts", "v1"); // 只是重写了一遍，内容没变
  await f.review.refresh();
  await f.settled();
  expect(viewed()).toEqual(["a.ts", "b.ts"]);
  f.write("b.ts", "v2");
  await f.settled();
  expect(viewed()).toEqual(["a.ts"]);
  expect([...f.review.store.getState().collapsed]).toEqual(["a.ts", "b.ts"]);
});

it("提交或还原后再出现的文件是新的改动，不再算已查看", async () => {
  const f = fixture(["a.ts", "b.ts"]);
  f.review.setVisible(true);
  await f.settled();
  f.review.toggleViewed("a.ts");
  await f.settled();
  f.disk.delete("a.ts");
  f.write("b.ts", "v2");
  await f.settled();
  f.write("a.ts", "v1");
  await f.settled();
  expect(f.review.store.getState().viewed.size).toBe(0);
});

it("换「隐藏空白」选项重读差异，读到前仍是旧的，已查看不受影响", async () => {
  const f = fixture(["a.ts"]);
  f.review.setVisible(true);
  f.review.want("a.ts");
  await f.settled();
  f.review.toggleViewed("a.ts");
  const diff = () => f.review.store.getState().files.get("a.ts")!.contents!.diff,
    before = diff(),
    slow = (f.gates.diff = gate());
  f.review.setShowWhitespace(true);
  await f.settled();
  expect(diff()).toBe(before);
  slow.open();
  await f.settled();
  expect(diff()).toContain("含空白");
  expect(f.review.store.getState().viewed.has("a.ts")).toBe(true);
});

it("一次标了很多已查看也都会读到", async () => {
  const names = Array.from({ length: 30 }, (_, i) => `f${i}.ts`),
    f = fixture(names);
  f.review.setVisible(true);
  await f.settled();
  for (const name of names) f.review.toggleViewed(name);
  await f.settled();
  expect(names.map(f.shown)).toEqual(names.map(() => "v1"));
});

it("定位到文件：从列表点的同时选中，从对话点开的不选中，滚到后清空", () => {
  const f = fixture(["a.ts"]),
    state = () => f.review.store.getState();
  f.review.reveal("/repo/a.ts");
  expect(state()).toMatchObject({ target: { path: "/repo/a.ts", alone: false }, selected: "/repo/a.ts" });
  f.review.revealed();
  f.review.reveal("b.ts", true);
  expect(state()).toMatchObject({ target: { path: "b.ts", alone: true }, selected: "/repo/a.ts" });
});

it.each([
  ["默认分支用宿主解析出的名字", { scope: "branch" as const }, "branch:HEAD"],
  ["指定的分支", { scope: "branch" as const, reference: "dev" }, "branch:dev"],
  ["未提交的不带基准", { scope: "uncommitted" as const }, "uncommitted:"],
])("评论归属：%s", async (_name, context, expected) => {
  const f = fixture(["a.ts"], context);
  f.review.setVisible(true);
  await f.settled();
  expect(f.review.commentScope()).toBe(expected);
});

it.each([
  ["工作区内的变化取相对路径", ["/repo/src/a.ts", "/repo/b.ts"], ["src/a.ts", "b.ts"]],
  ["Windows 的反斜杠", ["\\repo\\src\\a.ts"], ["src/a.ts"]],
  ["对象与日志不影响差异", ["/repo/.git/objects/ab", "/repo/.git/logs/HEAD"], []],
  [".gitignore 是普通文件", ["/repo/.gitignore"], [".gitignore"]],
  ["暂存、提交、切分支要全部核对", ["/repo/a.ts", "/repo/.git/index"], undefined],
  ["引用变化要全部核对", ["/repo/.git/refs/heads/main"], undefined],
  ["不知道变了什么要全部核对", [], undefined],
  ["不在仓库根下要全部核对", ["/other/a.ts"], undefined],
])("%s", (_name, paths, expected) => {
  const changed = changedInRepository(paths, "/repo/");
  expect(changed && [...changed]).toEqual(expected);
});

it("同一件事同时只做一次，途中又要求时做完再做一次", async () => {
  const log: string[] = [],
    slow = gate();
  let value = 1;
  const job = rerunnable(async () => {
    const seen = value;
    log.push(`读 ${seen}`);
    if (seen === 1) await slow.promise;
    log.push(`得 ${seen}`);
  });
  const first = job.run();
  value = 2;
  const again = Promise.all([job.run(), job.run()]);
  slow.open();
  await Promise.all([first, again]);
  expect(log).toEqual(["读 1", "得 1", "读 2", "得 2"]);
  expect(job.pending()).toBeUndefined();
});

it("有评论没写完的文件已提交或还原时先留在原来的位置，写完后去掉；没动过笔的不留", async () => {
  const f = fixture(["src/a.ts", "src/b.ts", "src/c.ts"]);
  f.review.setVisible(true);
  await f.settled();
  const draft = (path: string) => {
    f.drafts.open({ path, source: "v1", target: { side: "right", startLine: 1, endLine: 1 } as never });
    return f.drafts.store.getState().drafts.at(-1)!;
  };
  const written = draft("/repo/src/b.ts");
  f.drafts.write(written, "写到一半");
  draft("/repo/src/c.ts");
  f.disk.delete("src/b.ts");
  f.disk.delete("src/c.ts");
  f.write("src/a.ts", "v2");
  await f.settled();
  expect(f.paths()).toEqual(["src/a.ts", "src/b.ts"]);
  expect(f.review.store.getState().total).toBe(2);
  f.drafts.close(written);
  await f.review.release();
  expect(f.paths()).toEqual(["src/a.ts"]);
});
