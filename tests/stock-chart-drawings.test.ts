// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { Chart, OverlayCreate } from "klinecharts";
import type { StockChartDrawing } from "@ftai/plugin-sdk/app";
import {
  createDrawingLayer,
  projectDrawing,
} from "../packages/client/app/src/client/components/shared/stock-chart/klinecharts/drawings";

const segment: StockChartDrawing = {
  id: "segment",
  tool: "segment",
  locked: false,
  points: [{ timeMillis: 30, price: 10 }, { timeMillis: 70, price: 12 }],
};

describe("画线锚点", () => {
  it("按各周期的收盘时间向后对齐，原始锚点不变", () => {
    const daily = [{ openTimeMillis: 20, closeTimeMillis: 30 }, { openTimeMillis: 60, closeTimeMillis: 70 }];
    const weekly = [{ openTimeMillis: 11, closeTimeMillis: 40 }, { openTimeMillis: 51, closeTimeMillis: 80 }];
    const monthly = [{ openTimeMillis: 1, closeTimeMillis: 100 }];
    expect(projectDrawing(segment, daily, false)).toEqual([
      { timestamp: 30, value: 10 }, { timestamp: 70, value: 12 },
    ]);
    expect(projectDrawing(segment, weekly, false)).toEqual([
      { timestamp: 40, value: 10 }, { timestamp: 80, value: 12 },
    ]);
    expect(projectDrawing(segment, monthly, false)).toEqual([
      { timestamp: 100, value: 10 }, { timestamp: 100, value: 12 },
    ]);
    expect(segment.points.map(point => point.timeMillis)).toEqual([30, 70]);
  });

  it("分钟线隐藏双侧超界锚点，长周期允许未来，水平线只看价格", () => {
    const narrow = [{ openTimeMillis: 18, closeTimeMillis: 35 }];
    const late = [{ openTimeMillis: 31, closeTimeMillis: 100 }];
    expect(projectDrawing(segment, narrow, true)).toBeNull();
    expect(projectDrawing(segment, late, true)).toBeNull();
    expect(projectDrawing(segment, late, false)).toBeNull();
    expect(projectDrawing(segment, narrow, false)?.[1]?.timestamp).toBe(70);
    expect(projectDrawing({ ...segment, tool: "horizontalLine" }, late, true)).toEqual([
      { timestamp: 100, value: 10 },
    ]);
    const complete = [...narrow, ...late];
    expect(projectDrawing(segment, complete, true, 1)).toEqual([
      { dataIndex: -1, value: 10 }, { timestamp: 100, value: 12 },
    ]);
  });
});

function createFakeChart(paneDom: HTMLElement) {
  const overlays = new Map<string, OverlayCreate & { points: { timestamp?: number; value?: number }[] }>();
  const chart = {
    getDom: () => paneDom,
    convertToPixel: () => ({ x: 40, y: 50 }),
    createOverlay(spec: OverlayCreate) {
      if (spec.id) {
        overlays.set(spec.id, {
          ...spec,
          points: (spec.points ?? []) as { timestamp?: number; value?: number }[],
        });
      }
      return spec.id ?? null;
    },
    overrideOverlay(spec: OverlayCreate) {
      if (!spec.id || !overlays.has(spec.id)) return false;
      const existing = overlays.get(spec.id)!;
      overlays.set(spec.id, {
        ...existing,
        ...spec,
        points: (spec.points ?? existing.points) as { timestamp?: number; value?: number }[],
      });
      return true;
    },
    removeOverlay(filter: { id?: string }) {
      if (filter.id) overlays.delete(filter.id);
      return true;
    },
    getOverlays(filter?: { id?: string }) {
      if (!filter?.id) return [...overlays.values()];
      const found = overlays.get(filter.id);
      return found ? [found] : [];
    },
  } as unknown as Chart;
  return { chart, overlays };
}

describe("createDrawingLayer 文字编辑边界", () => {
  const candles = [
    { openTimeMillis: 10, closeTimeMillis: 30 },
    { openTimeMillis: 40, closeTimeMillis: 70 },
  ];
  const note: StockChartDrawing = {
    id: "note-1",
    tool: "text",
    locked: false,
    text: "旧注记",
    points: [{ timeMillis: 30, price: 10 }],
  };

  it("IME 合成期间点击画布清空选中态，compositionend 仍能提交文字编辑", async () => {
    const container = document.createElement("div");
    const paneDom = document.createElement("div");
    container.append(paneDom);
    const { chart, overlays } = createFakeChart(paneDom);
    const layer = createDrawingLayer(chart, container, () => "#000000", () => "文字");

    const onDrawingsChange = vi.fn();
    let selectedId: string | null = "note-1";
    const syncWith = (nextSelected: string | null) => {
      selectedId = nextSelected;
      layer.sync(
        {
          drawings: [note],
          drawingsEditable: true,
          selectedDrawingId: selectedId,
          onDrawingsChange,
          onSelectedDrawingChange: (id) => syncWith(id),
        },
        candles,
        false,
        0,
        "SYM_A",
      );
    };
    syncWith("note-1");

    const overlay = overlays.get("ftai_drawings:note-1")!;
    overlay.onDoubleClick?.({} as never);
    const input = container.querySelector<HTMLInputElement>("input.stock-chart-drawing-input");
    expect(input).not.toBeNull();

    // 中文输入法合成期间点击空白画布：先 blur（暂挂提交），画布 click 清空选中态并触发 sync
    input!.dispatchEvent(new Event("compositionstart"));
    input!.value = "新注记";
    input!.dispatchEvent(new Event("blur"));
    paneDom.dispatchEvent(new MouseEvent("click"));
    await Promise.resolve();
    expect(selectedId).toBeNull();
    expect(container.querySelector("input.stock-chart-drawing-input")).toBe(input);

    // 合成结束后应正常提交编辑，不因 selectedDrawingId 变 null 而丢失
    input!.dispatchEvent(new Event("compositionend"));
    expect(onDrawingsChange).toHaveBeenCalledTimes(1);
    expect(onDrawingsChange).toHaveBeenCalledWith(
      [{ ...note, text: "新注记" }],
      "move",
    );

    layer.dispose();
  });

  it("编辑已有文字期间切换标的时关闭输入框，延迟 blur/compositionend 不写入新标的", () => {
    const container = document.createElement("div");
    const paneDom = document.createElement("div");
    const { chart, overlays } = createFakeChart(paneDom);
    const layer = createDrawingLayer(chart, container, () => "#000000", () => "文字");

    const onChangeA = vi.fn();
    const onChangeB = vi.fn();
    layer.sync(
      {
        drawings: [note],
        drawingsEditable: true,
        selectedDrawingId: "note-1",
        onDrawingsChange: onChangeA,
      },
      candles,
      false,
      0,
      "SYM_A",
    );

    overlays.get("ftai_drawings:note-1")!.onDoubleClick?.({} as never);
    const input = container.querySelector<HTMLInputElement>("input.stock-chart-drawing-input")!;
    expect(input).not.toBeNull();
    input.dispatchEvent(new Event("compositionstart"));
    input.value = "误写到新标的";
    input.dispatchEvent(new Event("blur"));

    // 切换到已就绪的新标的 B（drawingsEditable 仍为 true）
    layer.sync(
      {
        drawings: [],
        drawingsEditable: true,
        selectedDrawingId: null,
        onDrawingsChange: onChangeB,
      },
      candles,
      false,
      0,
      "SYM_B",
    );
    expect(container.querySelector("input.stock-chart-drawing-input")).toBeNull();

    // 输入框卸载后延迟触发的 compositionend 不得写入标的 A 或 B
    input.dispatchEvent(new Event("compositionend"));
    expect(onChangeA).not.toHaveBeenCalled();
    expect(onChangeB).not.toHaveBeenCalled();

    layer.dispose();
  });

  it("新建文字期间切换标的时关闭输入框并清理草稿覆盖物", () => {
    const container = document.createElement("div");
    const paneDom = document.createElement("div");
    const { chart, overlays } = createFakeChart(paneDom);
    const layer = createDrawingLayer(chart, container, () => "#000000", () => "文字");

    const onChangeB = vi.fn();
    layer.sync(
      {
        drawings: [],
        drawingsEditable: true,
        drawingTool: "text",
        onDrawingsChange: vi.fn(),
        onDrawingToolChange: vi.fn(),
      },
      candles,
      false,
      0,
      "SYM_A",
    );

    const draftOverlay = [...overlays.values()][0]!;
    draftOverlay.onDrawEnd?.({
      overlay: { points: [{ timestamp: 30, value: 10 }] },
    } as never);
    const input = container.querySelector<HTMLInputElement>("input.stock-chart-drawing-input")!;
    expect(input).not.toBeNull();
    input.value = "新标的不应收到";

    // 切换到同样为空列表且已就绪的新标的 B
    layer.sync(
      {
        drawings: [],
        drawingsEditable: true,
        drawingTool: null,
        onDrawingsChange: onChangeB,
      },
      candles,
      false,
      0,
      "SYM_B",
    );
    expect(container.querySelector("input.stock-chart-drawing-input")).toBeNull();
    expect(overlays.size).toBe(0);

    input.dispatchEvent(new Event("blur"));
    expect(onChangeB).not.toHaveBeenCalled();

    layer.dispose();
  });
});
