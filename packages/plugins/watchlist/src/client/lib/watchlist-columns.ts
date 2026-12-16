import {
  autoColumnWidth,
  clampColumnWidth,
  columnEdgeVelocity,
  columnOffsets,
  dragColumnLeft,
  reorderColumns,
  type ColumnGeometry,
} from "../components/watchlist-columns.ts";

/** 指针移动超过这个距离才算拖动，之内仍是点击。 */
const DRAG_THRESHOLD = 4;
/** 键盘调整列宽的步长。 */
const KEY_STEP = 4;

// 拖动或拉宽列之后要拦下的那次尾随点击。放在模块级而不是实例里：换序提交后列定义变了，
// 页面会在这次 click 到达前（可晚于 pointerup 约 45ms）重建列布局实例，实例里的标记会随之丢失。
// 同一时刻只有一个指针手势，所有实例共用一个标记即可。
let suppressClick = false;
const clearSuppress = () => {
  suppressClick = false;
};

/** 列布局限于页面实例；手势与自动滚动离页时取消并释放捕获。 */
export function createWatchlistColumns<T extends ColumnGeometry>(
  definitions: readonly T[],
  table: () => HTMLTableElement | null,
  onChange?: (layout: { order: string[]; widths: Record<string, number> }) => void,
  manualColumnIds: readonly string[] = [],
) {
  let version = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    version++;
    for (const listener of listeners) listener();
  };

  let order = definitions.map((column) => column.id);
  const widths: Record<string, number> = {};
  // 设备偏好里的宽度都是用户主动调整后留下的；控制器重建时必须继续锁住它们。
  const manual = new Set(manualColumnIds);
  let active: { id: string; kind: "resize" | "reorder" } | null = null;
  let preview: string[] = [];
  let draggedLeft = 0;
  const byId = new Map(definitions.map((column) => [column.id, column]));
  const width = (id: string) => widths[id] ?? byId.get(id)!.width;
  const columns = () => order.map((id) => byId.get(id)!);
  const offsets = () => columnOffsets(order, width);
  const fixedWidth = () =>
    definitions
      .filter((column) => column.fixed)
      .reduce((sum, column) => sum + width(column.id), 0);
  const totalWidth = () => order.reduce((sum, id) => sum + width(id), 0);
  const previewOffsets = () => columnOffsets(preview, width);
  let gesture:
    | {
        id: string;
        kind: "resize" | "reorder";
        pointer: number;
        target: HTMLElement;
        startX: number;
        x: number;
        startWidth: number;
        oldWidth: number | undefined;
        wasManual: boolean;
        grab: number;
        viewport: HTMLElement;
      }
    | undefined;
  let frame = 0;
  let lastTime = 0;
  let disposed = false;
  let measureScheduled = false;
  const pendingMeasures = new Map<string, number>();

  function style(column: T): Record<string, string> {
    if (column.fixed) return { left: `${offsets()[column.id]}px` };
    if (active?.kind !== "reorder") return {};
    const position =
      active.id === column.id ? draggedLeft : previewOffsets()[column.id]!;
    return { transform: `translateX(${position - offsets()[column.id]!}px)` };
  }

  function flushMeasures() {
    measureScheduled = false;
    if (disposed || gesture || !pendingMeasures.size) {
      pendingMeasures.clear();
      return;
    }
    let changed = false;
    for (const [id, measured] of pendingMeasures) {
      const column = byId.get(id);
      if (!column) continue;
      const next = autoColumnWidth(column, width(id), measured, manual.has(id));
      if (next !== width(id)) {
        widths[id] = next;
        changed = true;
      }
    }
    pendingMeasures.clear();
    if (changed) notify();
  }

  function measure(id: string, measured: number) {
    // 手势期间冻结自动测量，避免拖动坐标基准被行情或语言刷新改变。
    // 同一提交批次里多行上报的列宽合并到单个微任务写回并通知一次，避免逐行读-写交错造成强制回流与级联重渲染。
    if (disposed || gesture) return;
    const column = byId.get(id);
    if (!column) return;
    const current = Math.max(width(id), pendingMeasures.get(id) ?? 0);
    const next = autoColumnWidth(column, current, measured, manual.has(id));
    if (next === current) return;
    pendingMeasures.set(id, next);
    if (!measureScheduled) {
      measureScheduled = true;
      queueMicrotask(flushMeasures);
    }
  }

  function updateReorder() {
    const g = gesture;
    if (!g) return;
    const rect = g.viewport.getBoundingClientRect();
    if (g.viewport.clientWidth <= fixedWidth()) {
      finish(false);
      return;
    }
    draggedLeft = dragColumnLeft({
      pointerX: g.x,
      grabOffset: g.grab,
      viewportLeft: rect.left,
      viewportWidth: g.viewport.clientWidth,
      fixedWidth: fixedWidth(),
      columnWidth: width(g.id),
      scrollLeft: g.viewport.scrollLeft,
    });
    preview = reorderColumns(
      columns().map((column) => ({ ...column, width: width(column.id) })),
      g.id,
      draggedLeft + width(g.id) / 2,
    );
  }

  function tick(time: number) {
    const g = gesture;
    if (!g || active?.kind !== "reorder") return;
    const rect = g.viewport.getBoundingClientRect();
    const speed = columnEdgeVelocity(
      g.x,
      rect.left + fixedWidth(),
      rect.left + g.viewport.clientWidth,
    );
    g.viewport.scrollLeft +=
      (speed * Math.min(32, time - (lastTime || time))) / 1000;
    lastTime = time;
    updateReorder();
    notify();
    if (gesture) frame = requestAnimationFrame(tick);
  }

  function start(event: PointerEvent, column: T, kind: "resize" | "reorder") {
    if (event.button !== 0 || gesture || (kind === "reorder" && column.fixed))
      return;
    const viewport = table()?.closest<HTMLElement>(
      "[data-scroll-area-viewport]",
    );
    if (
      !viewport ||
      (kind === "reorder" && viewport.clientWidth <= fixedWidth())
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    pendingMeasures.clear();
    const target = event.currentTarget as HTMLElement;
    gesture = {
      id: column.id,
      kind,
      pointer: event.pointerId,
      target,
      startX: event.clientX,
      x: event.clientX,
      startWidth: width(column.id),
      oldWidth: widths[column.id],
      wasManual: manual.has(column.id),
      grab: event.clientX - target.getBoundingClientRect().left,
      viewport,
    };
    // 换序要等越过拖动阈值才捕获指针：捕获后浏览器把 click 改派给 th，表头里的排序按钮就收不到单击。
    // 阈值内的移动与抬起由 window 上的监听接住，不依赖捕获。
    if (kind === "resize") {
      target.setPointerCapture(event.pointerId);
      active = { id: column.id, kind };
      document.body.classList.add("watchlist-column-resizing");
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancelPointer);
    target.addEventListener("lostpointercapture", cancelPointer);
    window.addEventListener("keydown", keydown);
    window.addEventListener("blur", cancel);
    notify();
  }

  function move(event: PointerEvent) {
    const g = gesture;
    if (!g || g.pointer !== event.pointerId) return;
    g.x = event.clientX;
    if (g.kind === "resize") {
      widths[g.id] = clampColumnWidth(
        byId.get(g.id)!,
        g.startWidth + g.x - g.startX,
      );
      if (g.x !== g.startX) manual.add(g.id);
    } else {
      if (!active && Math.abs(g.x - g.startX) <= DRAG_THRESHOLD) return;
      if (!active) {
        g.target.setPointerCapture(g.pointer);
        active = { id: g.id, kind: "reorder" };
        document.body.classList.add("watchlist-column-reordering");
        lastTime = 0;
        frame = requestAnimationFrame(tick);
      }
      updateReorder();
    }
    event.preventDefault();
    notify();
  }

  function finish(commit: boolean) {
    const g = gesture;
    if (!g) return;
    suppressClick = !!active;
    if (commit && active?.kind === "reorder") order = [...preview];
    if (!commit && g.kind === "resize") {
      if (g.oldWidth === undefined) delete widths[g.id];
      else widths[g.id] = g.oldWidth;
      if (!g.wasManual) manual.delete(g.id);
    }
    gesture = undefined;
    active = null;
    preview = [];
    cancelAnimationFrame(frame);
    g.target.removeEventListener("lostpointercapture", cancelPointer);
    if (g.target.hasPointerCapture(g.pointer))
      g.target.releasePointerCapture(g.pointer);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancelPointer);
    window.removeEventListener("keydown", keydown);
    window.removeEventListener("blur", cancel);
    document.body.classList.remove(
      "watchlist-column-resizing",
      "watchlist-column-reordering",
    );
    if (commit) onChange?.({ order: [...order], widths: { ...widths } });
    // 只拦截当前手势的尾随点击。这次 click 不一定与 pointerup 同一任务（实测可晚约 45ms），
    // 所以不能用 setTimeout(0) 清标记：拦下它时清，或者手势后再没有 click（抬起在表格外）时由下一次按下清。
    if (suppressClick)
      window.addEventListener("pointerdown", clearSuppress, {
        capture: true,
        once: true,
      });
    notify();
  }
  function up(event: PointerEvent) {
    if (event.pointerId === gesture?.pointer) finish(true);
  }
  function cancelPointer(event: PointerEvent) {
    if (event.pointerId === gesture?.pointer) finish(false);
  }
  function cancel() {
    finish(false);
  }
  function keydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      finish(false);
    }
  }
  function click(event: MouseEvent) {
    if (suppressClick) {
      event.preventDefault();
      event.stopPropagation();
      suppressClick = false;
    }
  }
  function resizeKey(event: KeyboardEvent, column: T) {
    if (
      gesture ||
      !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
    )
      return;
    event.preventDefault();
    widths[column.id] = clampColumnWidth(
      column,
      event.key === "Home"
        ? column.min
        : event.key === "End"
          ? column.max
          : width(column.id) + (event.key === "ArrowRight" ? KEY_STEP : -KEY_STEP),
    );
    manual.add(column.id);
    notify();
    onChange?.({ order: [...order], widths: { ...widths } });
  }
  return {
    getSnapshot: () => version,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    columns,
    width,
    fixedWidth,
    totalWidth,
    active: () => active,
    style,
    measure,
    start,
    cancel,
    click,
    resizeKey,
    dispose() {
      disposed = true;
      pendingMeasures.clear();
      measureScheduled = false;
      cancel();
      listeners.clear();
    },
  };
}
