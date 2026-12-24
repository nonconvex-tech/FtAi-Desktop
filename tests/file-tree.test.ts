import { expect, it, vi } from "vitest";
import { createFileTree, fileTreeRows } from "@/stores/react/file-tree";
import { deferred } from "./helpers/react-application";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

type Disk = Record<string, string[]>;

/** 内存里的目录：以 `/` 结尾的名字是文件夹。监听由用例决定何时就位、何时通知；收起或隐藏后不再通知。 */
function fixture(disk: Disk) {
  const watches = new Map<string, (paths: string[]) => void>(),
    lists: string[] = [];
  let listGate: Promise<void> | undefined,
    watchGate: Promise<void> | undefined;
  const files = {
    async listDir(_root: string, dir = "") {
      lists.push(dir);
      const names = disk[dir];
      await listGate;
      if (!names) throw new Error("gone");
      return names.map((item) => {
        const name = item.replace(/\/$/, "");
        return { name, path: `${dir}/${name}`, isDir: item.endsWith("/") };
      });
    },
    search: vi.fn(async () => [] as never[]),
    searchContent: vi.fn(async () => ({ files: [], totalMatches: 0, truncated: false })),
    cancelSearch: vi.fn(async () => {}),
    async rename(_root: string, from: string, to: string) {
      for (const dir of Object.keys(disk))
        if (dir === from || dir.startsWith(from + "/")) {
          disk[to + dir.slice(from.length)] = disk[dir]!;
          delete disk[dir];
        }
      disk["/r"] = disk["/r"]!.map((name) => (`/r/${name}` === from + "/" ? to.slice(3) + "/" : name));
      return to;
    },
  };
  const watcher = {
    async watch([target]: { path: string }[], onChange: (paths: string[]) => void) {
      await watchGate;
      watches.set(target!.path, onChange);
      return () => void watches.delete(target!.path);
    },
  };
  const tree = createFileTree(files as never, watcher as never, "/r");
  return {
    tree, disk, files, lists, watches,
    names: () => fileTreeRows(tree.store.getState(), "/r").map((row) => row.entry.path.slice(3)),
    change: (...paths: string[]) => watches.get("/r")?.(paths),
    /** 等已经发出的读取与监听走完；这里都是微任务，不主动触发新的读取。 */
    settled: () => new Promise<void>((resolve) => void setImmediate(resolve)),
    holdLists(gate?: Promise<void>) { listGate = gate; },
    holdWatches(gate?: Promise<void>) { watchGate = gate; },
  };
}

it("看不见时不读目录；看见后列出，隐藏 .git", async () => {
  const f = fixture({ "/r": [".git/", "src/", "a.ts"], "/r/src": ["b.ts"] });
  expect(f.lists).toEqual([]);
  f.tree.setVisible(true);
  await f.settled();
  expect(f.names()).toEqual(["src", "a.ts"]);
});

it("正在列目录时又有变化：不用过时的结果收尾，再列一次", async () => {
  const f = fixture({ "/r": ["a.ts"] });
  f.tree.setVisible(true);
  await f.settled();
  const gate = deferred<void>();
  f.holdLists(gate.promise);
  f.disk["/r"] = ["a.ts", "b.ts"];
  f.change("/r/b.ts");
  f.disk["/r"] = ["a.ts", "b.ts", "c.ts"];
  f.change("/r/b.ts");
  f.holdLists();
  gate.resolve();
  await f.settled();
  expect(f.names()).toEqual(["a.ts", "b.ts", "c.ts"]);
});

it("监听就位前的变化没人通知：就位后补列一次", async () => {
  const f = fixture({ "/r": ["a.ts"] }), gate = deferred<void>();
  f.holdWatches(gate.promise);
  f.tree.setVisible(true);
  await f.settled();
  f.disk["/r"] = ["a.ts", "b.ts"];
  gate.resolve();
  await f.settled();
  expect(f.names()).toEqual(["a.ts", "b.ts"]);
});

it("整棵树只在根目录挂一个监听；只重新列看得见的目录，收起或隐藏期间的变化再看到时补上", async () => {
  const f = fixture({ "/r": ["src/"], "/r/src": ["deep/"], "/r/src/deep": ["z.ts"] });
  f.tree.setVisible(true);
  await f.tree.reveal("/r/src/deep/z.ts");
  await f.settled();
  expect([...f.watches.keys()]).toEqual(["/r"]);
  f.tree.toggle("/r/src");
  f.lists.length = 0;
  f.disk["/r/src/deep"] = ["y.ts", "z.ts"];
  f.change("/r/src/deep/y.ts", "/r/node_modules/x/index.js");
  await f.settled();
  expect(f.lists).toEqual([]);
  f.tree.toggle("/r/src");
  await f.settled();
  expect(f.names()).toEqual(["src", "src/deep", "src/deep/y.ts", "src/deep/z.ts"]);
  f.tree.setVisible(false);
  expect(f.watches.size).toBe(0);
  f.disk["/r"] = ["src/", "n.ts"];
  f.tree.setVisible(true);
  await f.settled();
  expect(f.names()).toContain("n.ts");
});

it("不知道变了哪里时（断线重连、系统丢了事件）看得见的都重新列", async () => {
  const f = fixture({ "/r": ["src/"], "/r/src": ["a.ts"] });
  f.tree.setVisible(true);
  f.tree.expand("/r/src");
  await f.settled();
  for (const paths of [[], ["/r"]]) {
    f.lists.length = 0;
    f.change(...paths);
    await f.settled();
    expect(f.lists.sort()).toEqual(["/r", "/r/src"]);
  }
});

it.each([
  ["C:/p", "C:/p/src", "c:\\p\\src\\new.ts", "C:/p/src"],
  ["C:/", "C:/src", "C:\\new.ts", "C:/"],
  ["/", "/src", "/new.ts", "/"],
])("宿主报的路径对上树里的目录：工作区 %s", async (root, folder, changed, expected) => {
  let push: (paths: string[]) => void = () => {};
  const listDir = vi.fn(async (_root: string, dir: string) =>
      dir === root ? [{ name: "src", path: folder, isDir: true }] : []),
    watcher = { watch: async (_targets: unknown, onChange: typeof push) => { push = onChange; return () => {}; } },
    tree = createFileTree({ listDir, cancelSearch: async () => {} } as never, watcher as never, root);
  tree.setVisible(true);
  tree.expand(folder);
  await new Promise((resolve) => setImmediate(resolve));
  listDir.mockClear();
  push([changed]);
  expect(listDir.mock.calls.map((call) => call[1])).toEqual([expected]);
});

it("展开着的文件夹被移走又移回：仍是展开的，里面的新文件也在", async () => {
  const f = fixture({ "/r": ["src/", "a.ts"], "/r/src": ["b.ts"] });
  f.tree.setVisible(true);
  f.tree.expand("/r/src");
  await f.settled();
  f.disk["/r"] = ["a.ts"];
  f.change("/r/src");
  await f.settled();
  expect(f.names()).toEqual(["a.ts"]);
  f.disk["/r"] = ["src/", "a.ts"];
  f.disk["/r/src"] = ["b.ts", "c.ts"];
  f.change("/r/src");
  await f.settled();
  expect(f.names()).toEqual(["src", "src/b.ts", "src/c.ts", "a.ts"]);
});

it("改名展开着的文件夹：在新名字下仍展开", async () => {
  const f = fixture({ "/r": ["src/"], "/r/src": ["deep/"], "/r/src/deep": ["z.ts"] });
  f.tree.setVisible(true);
  await f.tree.reveal("/r/src/deep/z.ts");
  await f.tree.rename("/r/src", "lib");
  await f.tree.reveal("/r/lib/deep/z.ts");
  expect(f.names()).toEqual(["lib", "lib/deep", "lib/deep/z.ts"]);
});

it("读不了的目录标为失败，内容没变时不更新", async () => {
  const f = fixture({ "/r": ["src/"] });
  f.tree.setVisible(true);
  f.tree.expand("/r/src");
  await f.settled();
  expect(f.tree.store.getState().dirs.get("/r/src")).toBe("failed");
  const before = f.tree.store.getState();
  f.change("/r/b.ts");
  await f.settled();
  expect(f.tree.store.getState()).toBe(before);
});

it("新的搜索取代旧的，旧结果不能写回；退出搜索与销毁后也一样", async () => {
  const f = fixture({ "/r": [] }), old = deferred<never[]>(),
    hit = (fileName: string, isDir = false) => ({ path: fileName, fullPath: "/r/" + fileName, fileName, isDir, score: 1, indices: [] }) as never,
    query = (text: string, content = false) => ({ text, content, caseSensitive: false });
  f.files.search.mockReturnValueOnce(old.promise);
  const first = f.tree.search(query("a"));
  expect(f.tree.store.getState().search).toMatchObject({ content: false, status: "searching" });
  f.files.search.mockResolvedValueOnce([hit("b.ts"), hit("dir", true)]);
  await f.tree.search(query("b"));
  old.resolve([hit("a.ts")]);
  await first;
  expect(f.tree.store.getState().search?.names.map((item) => item.fileName)).toEqual(["b.ts"]);
  f.files.searchContent.mockRejectedValueOnce(new Error("boom"));
  await f.tree.search(query("c", true));
  expect(f.tree.store.getState().search).toMatchObject({ content: true, status: "failed", names: [] });
  await f.tree.search(null);
  expect(f.tree.store.getState().search).toBeNull();
  const late = deferred<never[]>();
  f.files.search.mockReturnValueOnce(late.promise);
  const last = f.tree.search(query("d"));
  f.tree.dispose();
  late.resolve([hit("d.ts")]);
  await last;
  expect(f.tree.store.getState().search?.status).toBe("searching");
});

it("每棵树的搜索各用各的标识，互不取消", async () => {
  const token = async () => {
    const f = fixture({ "/r": [] });
    await f.tree.search({ content: false, text: "a", caseSensitive: false });
    return (f.files.search.mock.calls as unknown[][])[0]![2];
  };
  expect(await token()).not.toBe(await token());
});
