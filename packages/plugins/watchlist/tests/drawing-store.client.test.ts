import { describe, expect, it } from "vitest";
import type { StockChartDrawing } from "@ftai/plugin-sdk/app";
import { chartDrawingChange, createDrawingStore } from "../src/client/lib/drawing-store.ts";

const line = (id: string): StockChartDrawing => ({
  id, tool: "horizontalLine", locked: false, points: [{ timeMillis: 100, price: 20 }],
});

describe("画线撤销和本机保存", () => {
  it("IME 失焦清空选中态后，move 仍能按快照差异定位并更新被修改的图形", () => {
    const a: StockChartDrawing = {
      id: "a", tool: "text", locked: false, text: "原注记", points: [{ timeMillis: 100, price: 20 }],
    };
    const b = line("b");
    const edited = { ...a, text: "新注记" };
    const change = chartDrawingChange([a, b], null, [edited, b], "move");
    expect(change).not.toBeNull();
    expect(change!([a, b])).toEqual([edited, b]);
  });

  it("清空是一步，历史按标的隔离，最多保留 40 步", async () => {
    const store = createDrawingStore({ load: async () => [], save: async () => {} });
    await Promise.all([store.load("A"), store.load("B")]);
    for (let i = 0; i < 45; ++i)
      await store.apply("A", current => [...current, line(String(i))]);
    expect(store.snapshot("A").past).toHaveLength(40);
    expect(store.snapshot("B").current).toEqual([]);
    await store.apply("A", () => []);
    await store.apply("A", "undo");
    expect(store.snapshot("A").current).toHaveLength(45);
    await store.apply("A", "redo");
    expect(store.snapshot("A").current).toEqual([]);
  });

  it("达到 200 个图形后拒绝新增，删除后可以继续添加", async () => {
    const starting = Array.from({ length: 200 }, (_, i) => line(String(i)));
    const store = createDrawingStore({ load: async () => starting, save: async () => {} });
    await store.load("A");
    await store.apply("A", current => [...current, line("extra")]);
    expect(store.snapshot("A").current).toEqual(starting);
    expect(store.snapshot("A").past).toEqual([]);
    await store.apply("A", current => current.slice(1));
    await store.apply("A", current => [...current, line("extra")]);
    expect(store.snapshot("A").current.at(-1)?.id).toBe("extra");
  });

  it("保存失败回滚这一笔，保留之后提交的独立编辑", async () => {
    let rejectFirst!: (error: Error) => void;
    const first = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
    const persisted: StockChartDrawing[][] = [];
    let called = false;
    const store = createDrawingStore({
      load: async () => [],
      async save(_symbol, drawings) {
        if (!called) {
          called = true;
          await first;
        }
        persisted.push(drawings);
      },
    });
    await store.load("A");
    const a = store.apply("A", current => [...current, line("a")]);
    const b = store.apply("A", current => [...current, line("b")]);
    store.select("A", "a");
    expect(store.snapshot("A").current.map(item => item.id)).toEqual(["a", "b"]);
    rejectFirst(new Error("disk"));
    expect(await Promise.all([a, b])).toEqual([false, true]);
    expect(persisted).toEqual([[line("b")]]);
    expect(store.snapshot("A").selectedDrawingId).toBeNull();
    await store.apply("A", "undo");
    expect(store.snapshot("A").current).toEqual([]);
  });
});
