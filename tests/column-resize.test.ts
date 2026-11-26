// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createColumnResize } from "@/lib/column-resize";
afterEach(() => document.body.classList.remove("change-sidebar-resizing"));
function fixture(edge: "left" | "right" = "left") {
  let width = 200;
  const finish = vi.fn(),
    target = document.createElement("div");
  target.setPointerCapture = vi.fn();
  target.hasPointerCapture = vi.fn(() => true);
  target.releasePointerCapture = vi.fn();
  const resize = createColumnResize({
    width: () => width,
    min: () => 100,
    max: () => 400,
    edge: () => edge,
    onResize: (value) => {
      width = value;
    },
    onFinish: finish,
  });
  const event = (x: number, id = 1) => ({
    button: 0,
    pointerId: id,
    clientX: x,
    currentTarget: target,
    preventDefault: vi.fn(),
  });
  return { resize, finish, target, event, width: () => width };
}
it("左右边方向、限宽和指针所有权明确；卸载释放原手柄捕获且只结束一次", () => {
  for (const edge of ["left", "right"] as const) {
    const a = fixture(edge);
    a.resize.startResize(a.event(200));
    a.resize.resize(a.event(250, 2));
    expect(a.width()).toBe(200);
    a.resize.resize(a.event(250));
    expect(a.width()).toBe(edge === "left" ? 150 : 250);
    a.resize.resize(a.event(-1000));
    expect(a.width()).toBe(edge === "left" ? 400 : 100);
    a.resize.dispose();
    a.resize.dispose();
    expect(a.finish).toHaveBeenCalledTimes(1);
    expect(a.target.releasePointerCapture).toHaveBeenCalledWith(1);
    a.resize.startResize(a.event(200));
    expect(a.resize.isDragging()).toBe(false);
  }
});
it("别的手柄销毁不清活动拖拽的全局状态，取消后才释放", () => {
  const a = fixture(),
    b = fixture();
  a.resize.startResize(a.event(100));
  b.resize.dispose();
  expect(document.body.classList.contains("change-sidebar-resizing")).toBe(
    true,
  );
  a.resize.finishResize(a.event(120));
  expect(document.body.classList.contains("change-sidebar-resizing")).toBe(
    false,
  );
  a.resize.dispose();
});
