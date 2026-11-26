import { describe, expect, it } from "vitest";
import { resolveEnsuredWindowSpan } from "../apps/electron/main/window-bounds";

const WORK_AREA = { x: 0, width: 1512 };

describe("撑宽窗口的横向几何", () => {
  it("右栏展开往右长，左边缘不动", () => {
    expect(resolveEnsuredWindowSpan({ x: 200, width: 736 }, 816, WORK_AREA, "right"))
      .toEqual({ x: 200, width: 816 });
  });

  it("左栏展开往左长，右边缘不动", () => {
    // 736 → 816 增加 80，左边缘退 80，右边缘仍在 936
    const next = resolveEnsuredWindowSpan({ x: 200, width: 736 }, 816, WORK_AREA, "left");
    expect(next).toEqual({ x: 120, width: 816 });
    expect(next!.x + next!.width).toBe(200 + 736);
  });

  it("往左长顶到工作区左边界就贴边，不越出屏幕", () => {
    expect(resolveEnsuredWindowSpan({ x: 20, width: 736 }, 816, WORK_AREA, "left"))
      .toEqual({ x: 0, width: 816 });
  });

  it("往右长顶到工作区右边界时回推左边缘，不越出屏幕", () => {
    // 右边缘原本在 1500，撑到 816 会到 1580，超出 1512，必须把左边缘推回 696
    expect(resolveEnsuredWindowSpan({ x: 764, width: 736 }, 816, WORK_AREA, "right"))
      .toEqual({ x: 696, width: 816 });
  });

  it("工作区本身放不下目标宽度时撑到工作区宽度为止", () => {
    const narrow = { x: 0, width: 800 };
    expect(resolveEnsuredWindowSpan({ x: 0, width: 736 }, 900, narrow, "left"))
      .toEqual({ x: 0, width: 800 });
  });

  it("已经够宽、目标非法、或工作区给不出更大宽度时不动窗口", () => {
    expect(resolveEnsuredWindowSpan({ x: 0, width: 900 }, 816, WORK_AREA, "right")).toBeNull();
    expect(resolveEnsuredWindowSpan({ x: 0, width: 736 }, 0, WORK_AREA, "right")).toBeNull();
    expect(resolveEnsuredWindowSpan({ x: 0, width: 736 }, Number.NaN, WORK_AREA, "right")).toBeNull();
    expect(resolveEnsuredWindowSpan({ x: 0, width: 736 }, 900, { x: 0, width: 736 }, "right")).toBeNull();
  });

  it("非工作区起点为 0 的屏幕（如 macOS 左侧菜单栏偏移）同样贴边正确", () => {
    const offset = { x: 100, width: 1400 };
    expect(resolveEnsuredWindowSpan({ x: 120, width: 736 }, 816, offset, "left"))
      .toEqual({ x: 100, width: 816 });
  });
});
