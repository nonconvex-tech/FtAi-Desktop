import { expect, it, vi } from "vitest";
import { createOpenFiles, shownText, type OpenFile } from "@/stores/react/open-files";
import type { WriteTextCheckedResult } from "@/types/host/files";
import { deferred } from "./helpers/react-application";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

/** 内存里的磁盘，写入按宿主的规则核对哈希；自动保存的计时由用例手动触发。 */
function fixture(initial: Record<string, string>, options: { manual?: string[]; tooLarge?: string[] } = {}) {
  const disk = new Map(Object.entries(initial)),
    writes: { path: string; text: string; status: string }[] = [],
    timers = new Set<() => void>();
  let readGate: Promise<void> | undefined,
    reached: (() => void) | undefined,
    writeGate: Promise<void> | undefined,
    denied = false,
    offline = false;
  const hash = (text: string) => "#" + text;
  const files = {
    async read(path: string) {
      const text = disk.get(path) ?? null;
      return {
        exists: text !== null, isFile: text !== null, isDirectory: false, text,
        base64: null, mimeType: null, tooLarge: false, sizeBytes: text?.length ?? 0,
      };
    },
    async readChecked(path: string) {
      const text = disk.get(path) ?? null;
      const wait = readGate;
      reached?.();
      await wait;
      return {
        exists: text !== null, isDirectory: false, tooLarge: !!options.tooLarge?.includes(path), binary: false, text,
        hash: text === null ? null : hash(text), sizeBytes: text?.length ?? 0,
        hasReplacementChars: false, savesOnlyOnPress: !!options.manual?.includes(path),
      };
    },
    async writeChecked(path: string, text: string, expected?: string | null): Promise<WriteTextCheckedResult> {
      await writeGate;
      if (offline) throw new Error("disconnected");
      const current = disk.get(path);
      const result: WriteTextCheckedResult = denied
        ? { status: "denied", reason: "read-only" }
        : expected && current === undefined
          ? { status: "missing" }
          : expected && hash(current!) !== expected
            ? { status: "conflict", currentHash: hash(current!) }
            : { status: "ok", hash: hash(text), sizeBytes: text.length };
      if (result.status === "ok") disk.set(path, text);
      writes.push({ path, text, status: result.status });
      return result;
    },
  };
  const open = createOpenFiles(files, (run) => {
    timers.add(run);
    return () => timers.delete(run);
  });
  return {
    disk, writes, files: open,
    async open(path: string) {
      const file = open.open(path);
      await file.load();
      return file;
    },
    /** 停顿够久：触发已排上的自动保存并等它写完。 */
    async pause(file: OpenFile) {
      for (const run of [...timers]) {
        timers.delete(run);
        run();
      }
      await file.settle();
    },
    scheduled: () => timers.size,
    /** 开始一次读取，停在已取到内容、结果还没返回的时刻；之后的读取不受影响。 */
    async stalledLoad(file: OpenFile) {
      const wait = deferred<void>(), taken = deferred<void>();
      readGate = wait.promise;
      reached = taken.resolve;
      const loading = file.load();
      await taken.promise;
      readGate = reached = undefined;
      return () => {
        wait.resolve();
        return loading;
      };
    },
    holdWrites() {
      const wait = deferred<void>();
      writeGate = wait.promise;
      return () => {
        writeGate = undefined;
        wait.resolve();
      };
    },
    deny: (value: boolean) => { denied = value; },
    disconnect: (value: boolean) => { offline = value; },
  };
}
const text = (file: OpenFile) => file.store.getState().text;

it("停顿后自动保存，改回原文不写", async () => {
  const f = fixture({ "/a": "old" }), file = await f.open("/a");
  file.edit("new");
  expect(file.unsaved()).toBe("pending");
  await f.pause(file);
  expect(f.disk.get("/a")).toBe("new");
  expect(file.unsaved()).toBeNull();
  file.edit("newer");
  file.edit("new");
  expect(f.scheduled()).toBe(0);
  expect(f.writes).toHaveLength(1);
});

it("保存途中继续输入：等前一次写完再写，最后输入的也落盘", async () => {
  const f = fixture({ "/a": "old" }), file = await f.open("/a");
  file.edit("A");
  const release = f.holdWrites(), first = file.save();
  file.edit("AB");
  const second = file.save();
  release();
  await Promise.all([first, second]);
  expect(f.writes.map((write) => [write.text, write.status])).toEqual([["A", "ok"], ["AB", "ok"]]);
  expect(f.disk.get("/a")).toBe("AB");
});

it.each([
  ["conflict", (f: ReturnType<typeof fixture>) => f.disk.set("/a", "theirs")],
  ["missing", (f: ReturnType<typeof fixture>) => f.disk.delete("/a")],
  ["failed", (f: ReturnType<typeof fixture>) => f.deny(true)],
  ["failed", (f: ReturnType<typeof fixture>) => f.disconnect(true)],
] as const)("保存没成功（%s）：改动留着、不再自动重试，用户确认后写入", async (reason, setup) => {
  const f = fixture({ "/a": "old" }), file = await f.open("/a");
  setup(f);
  file.edit("mine");
  await f.pause(file);
  expect(file.unsaved()).toBe(reason);
  file.edit("mine2");
  expect(f.scheduled()).toBe(0);
  const attempts = f.writes.length;
  await f.files.settle("/a");
  expect(f.writes).toHaveLength(attempts);
  f.deny(false);
  f.disconnect(false);
  await file.save(reason !== "failed");
  expect(f.disk.get("/a")).toBe("mine2");
  expect(file.unsaved()).toBeNull();
});

it("冲突后放弃：换成磁盘上现在的内容，再改能正常保存", async () => {
  const f = fixture({ "/a": "old" }), file = await f.open("/a");
  f.disk.set("/a", "theirs");
  file.edit("mine");
  await f.pause(file);
  const discarded = file.discard();
  expect(text(file)).toBe("mine");
  await discarded;
  expect(text(file)).toBe("theirs");
  file.edit("theirs+");
  await f.pause(file);
  expect(f.disk.get("/a")).toBe("theirs+");
});

it("手动保存的文件只在用户按保存时写", async () => {
  const f = fixture({ "/a": "old" }, { manual: ["/a"] }), file = await f.open("/a");
  file.edit("new");
  expect(file.unsaved()).toBe("manual");
  expect(f.scheduled()).toBe(0);
  file.saveIfPending();
  f.files.flush();
  await f.files.settle("/a");
  expect(f.writes).toEqual([]);
  await f.files.save("/a");
  expect(f.disk.get("/a")).toBe("new");
});

it("刷新：没有改动时换成磁盘内容；有改动时留着改动，磁盘变过就报冲突", async () => {
  const f = fixture({ "/a": "old" }), file = await f.open("/a");
  f.disk.set("/a", "theirs");
  await file.load();
  expect(text(file)).toBe("theirs");
  file.edit("mine");
  await file.load();
  expect(file.unsaved()).toBe("pending");
  f.disk.set("/a", "theirs2");
  await file.load();
  expect(text(file)).toBe("mine");
  expect(file.unsaved()).toBe("conflict");
  // 磁盘又变回当初那份：不再算冲突，恢复自动保存
  f.disk.set("/a", "theirs");
  await file.load();
  expect(file.unsaved()).toBe("pending");
});

it("读到一半时保存过：不用旧内容盖掉刚写的", async () => {
  const f = fixture({ "/a": "old" }), file = await f.open("/a");
  const finish = await f.stalledLoad(file);
  file.edit("new");
  await file.save();
  await finish();
  expect(text(file)).toBe("new");
  expect(file.unsaved()).toBeNull();
});

it("先发出的读取后返回：以最后一次读取为准", async () => {
  const f = fixture({ "/a": "1" }), file = await f.open("/a");
  f.disk.set("/a", "2");
  const finishStale = await f.stalledLoad(file);
  f.disk.set("/a", "3");
  await file.load();
  await finishStale();
  expect(text(file)).toBe("3");
});

it("换行与 BOM 按原文件写回；只有改到的那个字不同", async () => {
  const source = "\uFEFFone\r\ntwo\r\nthree\r\n";
  const f = fixture({ "/a": source }), file = await f.open("/a");
  expect(text(file)).toBe("one\ntwo\nthree\n");
  file.edit("one\ntwo!\nthree\n");
  await f.pause(file);
  expect(f.disk.get("/a")).toBe("\uFEFFone\r\ntwo!\r\nthree\r\n");
});

it("同一路径的不同写法共用一份；一处释放不影响另一处", async () => {
  const f = fixture({ "C:\\repo\\a.ts": "old" }, { manual: ["C:\\repo\\a.ts"] }),
    first = await f.open("C:\\repo\\a.ts"),
    second = await f.open("c:/Repo/./a.ts");
  first.edit("mine");
  expect(text(second)).toBe("mine");
  first.release();
  first.release();
  await f.files.settle("C:\\repo\\a.ts");
  expect(second.unsaved()).toBe("manual");
  await second.save();
  expect(f.disk.get("C:\\repo\\a.ts")).toBe("mine");
});

it("面板收起后没保存的改动仍在，再打开接着编辑；确认不保存才丢掉", async () => {
  const f = fixture({ "/a": "old" }, { manual: ["/a"] }), file = await f.open("/a");
  file.edit("mine");
  file.release();
  await f.files.settle("/a");
  const again = await f.open("/a");
  expect(text(again)).toBe("mine");
  f.files.forget("/a");
  again.release();
  expect(f.files.unsaved("/a")).toBeNull();
  expect(text(await f.open("/a"))).toBe("old");
});

it("释放时会自动保存的改动先写完再回收", async () => {
  const f = fixture({ "/a": "old" }), file = await f.open("/a");
  file.edit("new");
  file.release();
  await f.files.settle("/a");
  expect(f.disk.get("/a")).toBe("new");
});

it("改名文件夹：能自动保存的先写到原路径，其余改动跟到新路径", async () => {
  const f = fixture({ "/d/a": "a", "/d/.mcp.json": "{}" }, { manual: ["/d/.mcp.json"] }),
    auto = await f.open("/d/a"),
    manual = await f.open("/d/.mcp.json");
  auto.edit("a2");
  manual.edit("{1}");
  await f.files.rename("/d", async () => {
    expect(f.disk.get("/d/a")).toBe("a2");
    for (const name of ["a", ".mcp.json"]) {
      f.disk.set("/e/" + name, f.disk.get("/d/" + name)!);
      f.disk.delete("/d/" + name);
    }
    return "/e";
  });
  expect(f.files.unsaved("/d/.mcp.json")).toBeNull();
  expect(f.files.unsaved("/e/.mcp.json")).toBe("manual");
  await f.files.save("/e/.mcp.json");
  expect([...f.disk]).toEqual([["/e/a", "a2"], ["/e/.mcp.json", "{1}"]]);
});

it("页面卸载时只发出会自动保存的改动", async () => {
  const f = fixture({ "/a": "a", "/b": "b", "/m": "m" }, { manual: ["/m"] }),
    a = await f.open("/a"),
    b = await f.open("/b"),
    m = await f.open("/m");
  f.disk.set("/b", "theirs");
  b.edit("b2");
  await f.pause(b);
  a.edit("a2");
  m.edit("m2");
  f.files.dispose();
  await a.settle();
  expect(Object.fromEntries(f.disk)).toEqual({ "/a": "a2", "/b": "theirs", "/m": "m" });
});

it("文档预览不读内容；读不出文本的文件只有元信息，不能编辑", async () => {
  const f = fixture({ "/a.pdf": "pdf" }), pdf = await f.open("/a.pdf");
  expect(pdf.store.getState()).toMatchObject({ loading: false, snapshot: null, text: null });
  const missing = await f.open("/gone");
  expect(missing.store.getState()).toMatchObject({ snapshot: { exists: false }, text: null });
  missing.edit("x");
  expect(missing.unsaved()).toBeNull();
});

it("有没有没保存的改动：任何一个文件没写进磁盘就算，标签已经不在的也算", async () => {
  const f = fixture({ "/a": "a", "/m": "m" }, { manual: ["/m"] }),
    a = await f.open("/a"),
    m = await f.open("/m"),
    unsaved = () => f.files.store.getState().unsaved;
  expect(unsaved()).toBe(false);
  a.edit("a2");
  expect(unsaved()).toBe(true);
  await f.pause(a);
  expect(unsaved()).toBe(false);
  // 保存没成功的一直算，放弃后才不算
  f.disk.set("/a", "theirs");
  a.edit("a3");
  await f.pause(a);
  expect(unsaved()).toBe(true);
  await a.discard();
  expect(unsaved()).toBe(false);
  m.edit("m2");
  m.release();
  await f.files.settle("/m");
  expect(unsaved()).toBe(true);
  f.files.forget("/m");
  expect(unsaved()).toBe(false);
});

it("过大的文件只读：显示的换行统一，评论按读到的原文认领，不能编辑", async () => {
  const f = fixture({ "/big": "a\r\nb\r\n" }, { tooLarge: ["/big"] }), big = await f.open("/big");
  expect(shownText(big.store.getState())).toBe("a\nb\n");
  expect(big.source("a\nb\n")).toBe("a\r\nb\r\n");
  big.edit("x");
  await big.settle();
  expect(big.unsaved()).toBeNull();
  expect(f.disk.get("/big")).toBe("a\r\nb\r\n");
});
