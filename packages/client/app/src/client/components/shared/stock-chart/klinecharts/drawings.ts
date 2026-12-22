import { stockChartDrawingLimits, stockChartDrawingPointCounts } from "@ftai/plugin-sdk/stock-chart";
import type { StockChartDrawing, StockChartDrawingProps, StockChartDrawingTool } from "@ftai/plugin-sdk/app";
import { DRAG_DBLCLICK_GUARD_MS } from "../types";
import type { Chart, OverlayCreate, OverlayCreateFiguresCallback, OverlayMode, Point } from "klinecharts";

const GROUP = "ftai_drawings";
/** 主图窗格 id；控制器引用同一个常量。 */
export const MAIN_PANE_ID = "candle_pane";
const PASSIVE_FIGURE = "ftai_drawing_passive";
const OVERLAYS: Record<StockChartDrawingTool, string> = {
  horizontalLine: "horizontalStraightLine",
  verticalLine: "verticalStraightLine",
  arrowSegment: "ftai_arrow_segment",
  triangle: "ftai_triangle",
  ellipse: "ftai_ellipse",
  ray: "rayLine",
  segment: "segment",
  straightLine: "straightLine",
  parallelChannel: "parallelStraightLine",
  priceChannel: "priceChannelLine",
  fibonacci: "fibonacciLine",
  rect: "ftai_drawing_rect",
  text: "ftai_drawing_text",
};
const MAGNET: Record<NonNullable<StockChartDrawingProps["drawingMagnet"]>, OverlayMode> = {
  off: "normal",
  weak: "weak_magnet",
  strong: "strong_magnet",
};
const overlayId = (id: string) => GROUP + ":" + id;
type CandleTimes = { openTimeMillis: number; closeTimeMillis: number };

const readonlyName = (name: string) => `ftai_readonly_${name}`;
const editableName = (name: string) => `ftai_editable_${name}`;
type PassiveFigure = { name: string; attrs: unknown; styles: unknown };

export function registerDrawingOverlays(lib: typeof import("klinecharts")) {
  lib.registerOverlay({
    name: OVERLAYS.arrowSegment, totalStep: 3, needDefaultPointFigure: true,
    createPointFigures: ({ coordinates: [a, b] }) => {
      if (!a || !b) return [];
      // 两翼沿线段反向对称展开约 27°，短线时翼长最多占一半，避免遮住起点。
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      const length = Math.min(10, Math.hypot(b.x - a.x, b.y - a.y) / 2);
      const wings = [-0.48, 0.48].map(offset => ({
        x: b.x - length * Math.cos(angle + offset), y: b.y - length * Math.sin(angle + offset),
      }));
      return { type: "line", attrs: [{ coordinates: [a, b] }, { coordinates: [wings[0], b, wings[1]] }] };
    },
  });
  lib.registerOverlay({
    name: OVERLAYS.triangle, totalStep: 4, needDefaultPointFigure: true,
    createPointFigures: ({ coordinates }) => coordinates.length < 2 ? [] : {
      type: "line", attrs: { coordinates: coordinates.length === 3 ? [...coordinates, coordinates[0]] : coordinates },
    },
  });
  lib.registerOverlay({
    name: OVERLAYS.ellipse, totalStep: 3, needDefaultPointFigure: true,
    createPointFigures: ({ coordinates: [a, b] }) => {
      if (!a || !b) return [];
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      // 复用库的线段图元，使椭圆的选中命中和只读投影与其余画线一致。
      const coordinates = Array.from({ length: 65 }, (_, i) => {
        const angle = i * Math.PI / 32;
        return { x: cx + (b.x - cx) * Math.cos(angle), y: cy + (b.y - cy) * Math.sin(angle) };
      });
      return { type: "line", attrs: { coordinates } };
    },
  });
  lib.registerOverlay({
    name: OVERLAYS.rect,
    totalStep: stockChartDrawingPointCounts.rect + 1,
    needDefaultPointFigure: true,
    createPointFigures: ({ coordinates: [a, b] }) => !a || !b ? [] : ({
      type: "rect",
      attrs: {
        x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
        width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y),
      },
      styles: { style: "stroke_fill" },
    }),
  });
  lib.registerOverlay<string>({
    name: OVERLAYS.text,
    totalStep: stockChartDrawingPointCounts.text + 1,
    needDefaultPointFigure: true,
    createPointFigures: ({ coordinates: [point], overlay }) => point && overlay.extendData ? ({
      type: "text",
      attrs: { ...point, x: point.x + 5, text: overlay.extendData, baseline: "middle" },
    }) : [],
  });
  lib.registerFigure<PassiveFigure>({
    name: PASSIVE_FIGURE,
    checkEventOn: () => false,
    draw(ctx, figure) {
      const Base = lib.getFigureClass(figure.name);
      if (Base) new Base(figure).draw(ctx);
    },
  });
  for (const tool of Object.keys(OVERLAYS) as StockChartDrawingTool[]) {
    const name = OVERLAYS[tool];
    const Base = lib.getOverlayClass(name);
    const base = Base && new Base();
    if (!base?.createPointFigures || base.totalStep !== stockChartDrawingPointCounts[tool] + 1)
      throw new Error(`Unexpected KLineChart overlay template: ${name}`);
    const figures = base.createPointFigures;
    // ignoreEvent 不会排除命中检测。只读覆盖物用绘法相同、命中恒为 false 的图元。
    const passive: OverlayCreateFiguresCallback<unknown> = params =>
      [figures(params)].flat().map(figure => ({
        type: PASSIVE_FIGURE,
        attrs: (Array.isArray(figure.attrs) ? figure.attrs : [figure.attrs]).map(attrs => ({
          name: figure.type, attrs,
          styles: {
            ...Object(params.chart.getStyles().overlay[figure.type]),
            ...Object(params.overlay.styles?.[figure.type]),
            ...Object(figure.styles),
          },
        })),
      }));
    lib.registerOverlay({
      name: editableName(name), totalStep: base.totalStep,
      needDefaultPointFigure: true,
      performEventMoveForDrawing: base.performEventMoveForDrawing,
      performEventPressedMove: base.performEventPressedMove,
      // 图形本体负责选中，仅默认锚点图元响应拖动。
      createPointFigures: params => [figures(params)].flat().map(figure => ({
        ...figure,
        ignoreEvent: figure.ignoreEvent === true ? true : [
          ...(figure.ignoreEvent || []), "onPressedMoveStart",
        ],
      })),
    });
    lib.registerOverlay({ name: readonlyName(name), totalStep: base.totalStep, createPointFigures: passive });
  }

}

/** 库在两根之间取左边；收盘时刻标记的是区间末尾，要先对齐到右边那根。 */
export function projectDrawing(drawing: StockChartDrawing, candles: readonly CandleTimes[], minute: boolean, offset = 0): Partial<Point>[] | null {
  const first = candles[0], last = candles[candles.length - 1];
  if (!first || !last) return null;
  if (drawing.tool === "horizontalLine")
    return [{ timestamp: last.closeTimeMillis, value: drawing.points[0]!.price }];
  const points: Partial<Point>[] = [];
  for (const { timeMillis, price } of drawing.points) {
    if (timeMillis < first.openTimeMillis || (minute && timeMillis > last.closeTimeMillis)) return null;
    let lo = 0, hi = candles.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (candles[mid]!.closeTimeMillis < timeMillis) lo = mid + 1;
      else hi = mid;
    }
    // 只读格子只把所选范围喂给图库；已加载但在图外的数据仍按原索引投影。
    points.push(lo < offset
      ? { dataIndex: lo - offset, value: price }
      : { timestamp: candles[lo]?.closeTimeMillis ?? timeMillis, value: price });
  }
  return points;
}

export function createDrawingLayer(
  chart: Chart,
  container: HTMLElement,
  color: () => string,
  textLabel: () => string,
) {
  let props: StockChartDrawingProps = {};
  let selected: string | null = null;
  const rendered = new Map<string, { key: string; name: string }>();
  let draft: { id: string; tool: StockChartDrawingTool } | null = null;
  let dragging: { id: string; point: number; start: Partial<Point> } | null = null;
  let editor: HTMLInputElement | null = null;
  let editing: {
    id: string;
    creating: boolean;
    drawing: StockChartDrawing;
    idsKey: string;
    minute: boolean;
    contextKey: string;
  } | null = null;
  let drawingClick = false;
  let settledAt = -Infinity;
  let currentCandles: readonly CandleTimes[] = [];
  let minute = false;
  let offset = 0;
  let currentContextKey = "";
  const canEdit = () => !!props.drawingsEditable && !props.drawingsHidden;
  const list = () => props.drawings ?? [];
  const drawingIdsKey = (items: readonly StockChartDrawing[]) => items.map(item => item.id).join("\0");
  const mode = () => MAGNET[props.drawingMagnet ?? "weak"];
  const choose = (id: string | null) => {
    selected = id;
    props.onSelectedDrawingChange?.(id);
  };
  const emit = (drawing: StockChartDrawing, reason: "create" | "move") => {
    props.onDrawingsChange?.(
      reason === "create" ? [...list(), drawing] : list().map(item => item.id === drawing.id ? drawing : item),
      reason,
    );
  };
  function closeEditor() {
    const input = editor;
    editor = null;
    editing = null;
    input?.remove();
  }
  function editText(drawing: StockChartDrawing, creating: boolean, point: Partial<Point>) {
    closeEditor();
    const xy = chart.convertToPixel(point, { paneId: MAIN_PANE_ID, absolute: true }) as { x?: number; y?: number };
    if (xy.x === undefined || xy.y === undefined) return;
    const input = container.ownerDocument.createElement("input");
    input.type = "text";
    input.value = drawing.text ?? "";
    input.setAttribute("aria-label", textLabel());
    input.className = "stock-chart-drawing-input";
    input.style.left = Math.max(0, Math.min(xy.x, container.clientWidth - 168)) + "px";
    input.style.top = Math.max(0, Math.min(xy.y, container.clientHeight - 26)) + "px";
    let composing = false;
    let pendingBlur = false;
    // 新建文字没提交（Escape 或空白）时，图上已画好的覆盖物不会进列表，要当场移除，不等下次 sync。
    const discard = () => {
      chart.removeOverlay({ id: overlayId(drawing.id) });
      rendered.delete(drawing.id);
    };
    const finish = (focus: boolean) => {
      if (editor !== input) return;
      const text = Array.from(input.value.trim()).slice(0, stockChartDrawingLimits.textLength).join("");
      closeEditor();
      if (text && text !== drawing.text) {
        emit({ ...drawing, text }, creating ? "create" : "move");
        choose(drawing.id);
      } else if (creating) discard();
      if (focus) container.closest<HTMLElement>("[tabindex]")?.focus({ preventScroll: true });
    };
    const clamp = () => {
      const chars = Array.from(input.value);
      if (chars.length > stockChartDrawingLimits.textLength) input.value = chars.slice(0, stockChartDrawingLimits.textLength).join("");
    };
    input.addEventListener("input", () => { if (!composing) clamp(); });
    input.addEventListener("compositionstart", () => { composing = true; });
    input.addEventListener("compositionend", () => {
      composing = false;
      clamp();
      if (pendingBlur) finish(false);
    });
    input.addEventListener("blur", () => {
      if (composing) pendingBlur = true;
      else finish(false);
    });
    input.addEventListener("keydown", event => {
      event.stopPropagation();
      if (event.isComposing || composing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeEditor();
        if (creating) discard();
        container.closest<HTMLElement>("[tabindex]")?.focus({ preventScroll: true });
      }
    });
    editor = input;
    editing = {
      id: drawing.id,
      creating,
      drawing,
      idsKey: drawingIdsKey(list()),
      minute,
      contextKey: currentContextKey,
    };
    container.append(input);
    input.focus();
    input.select();
  }
  function stopDraft() {
    if (draft) chart.removeOverlay({ id: overlayId(draft.id) });
    draft = null;
  }
  const rightClick: OverlayCreate["onRightClick"] = event => event.preventDefault?.();
  function appearance(customColor?: string): OverlayCreate["styles"] {
    const ink = customColor ?? color();
    return {
      line: { color: ink },
      point: { color: ink, borderColor: ink, activeColor: ink, activeBorderColor: ink },
      rect: { borderColor: ink, color: "transparent" },
      text: { color: ink, backgroundColor: "transparent" },
    };
  }
  function overlay(drawing: StockChartDrawing, points?: Partial<Point>[]): OverlayCreate {
    const { id, tool } = drawing;
    const editable = canEdit();
    return {
      id: overlayId(id), name: editable ? editableName(OVERLAYS[tool]) : readonlyName(OVERLAYS[tool]), groupId: GROUP, paneId: MAIN_PANE_ID,
      ...(points ? { points } : {}),
      mode: mode(),
      lock: !editable || drawing.locked || (points !== undefined && selected !== id),
      needDefaultPointFigure: editable && (!points || selected === id),
      needDefaultXAxisFigure: false,
      needDefaultYAxisFigure: false,
      styles: appearance(drawing.style?.color),
      extendData: drawing.text ?? "",
      onRightClick: rightClick,
      onClick: () => {
        drawingClick = true;
        if (canEdit() && !draft && list().some(item => item.id === id)) choose(id);
      },
      onDoubleClick: () => {
        settledAt = performance.now();
        if (!canEdit() || tool !== "text") return;
        const current = list().find(item => item.id === id);
        const point = chart.getOverlays({ id: overlayId(id) })[0]?.points[0];
        if (current && !current.locked && point) editText(current, false, point);
      },
      onPressedMoveStart: event => {
        const key = event.figure?.key?.match(/^overlay_figure_point_(\d+)$/);
        const point = key ? Number(key[1]) : -1;
        const original = event.overlay.points[point];
        if (canEdit() && original) dragging = { id, point, start: { ...original } };
      },
      onPressedMoveEnd: event => {
        const press = dragging;
        dragging = null;
        if (!press || press.id !== id) return;
        rendered.set(id, { key: "", name: editableName(OVERLAYS[tool]) });
        const current = list().find(item => item.id === id);
        const point = event.overlay.points[press.point];
        if (canEdit() && current && !current.locked && point && Number.isFinite(point.timestamp) &&
            Number.isFinite(point.value) &&
            (press.start.timestamp !== point.timestamp || press.start.value !== point.value)) {
          // 水平线与时间没动的锚点保持原时间。
          const keepTime = tool === "horizontalLine" || press.start.timestamp === point.timestamp;
          emit({
            ...current,
            points: current.points.map((value, index) => index === press.point
              ? { timeMillis: keepTime ? value.timeMillis : point.timestamp!, price: point.value! }
              : value),
          }, "move");
        }
        queueMicrotask(() => sync(props, currentCandles, minute, offset, currentContextKey));
      },
    };
  }

  // 行情图的横轴锚点吸附到 K 线。Shift 保留该时间坐标，按屏幕宽度回算第二点的价格。
  let shiftPressed = false;
  const readModifier = (event: PointerEvent) => { shiftPressed = event.shiftKey; };
  container.addEventListener("pointermove", readModifier, true);
  container.addEventListener("pointerdown", readModifier, true);
  function constrainEllipse(points: Partial<Point>[]) {
    if (!shiftPressed || points.length !== 2) return;
    const filter = { paneId: MAIN_PANE_ID };
    const pixels = chart.convertToPixel(points, filter);
    if (!Array.isArray(pixels)) return;
    const [a, b] = pixels;
    if (a?.x == null || a.y == null || b?.x == null || b.y == null) return;
    const y = a.y + (b.y < a.y ? -1 : 1) * Math.abs(b.x - a.x);
    const converted = chart.convertFromPixel([{ x: b.x, y }], filter);
    const price = Array.isArray(converted) ? converted[0]?.value : converted.value;
    if (price !== undefined && Number.isFinite(price)) points[1]!.value = price;
  }
  let disposed = false;
  function sync(
    next: StockChartDrawingProps,
    candles: readonly CandleTimes[],
    minutePeriod: boolean,
    candleOffset: number,
    contextKey = "",
  ) {
    if (disposed) return;
    props = next;
    currentCandles = candles;
    minute = minutePeriod;
    offset = candleOffset;
    currentContextKey = contextKey;
    selected = canEdit() ? props.selectedDrawingId ?? null : null;
    const tool = canEdit() && candles.length ? props.drawingTool : null;
    if (draft && draft.tool !== tool) stopDraft();
    // 切换标的、周期或编辑中的图形已不存在/被锁定时先关闭文字输入框，避免延迟触发的 blur/compositionend 把旧标的文字写到新标的上。
    const idsKey = drawingIdsKey(list());
    const editorStale =
      !!editing &&
      (!canEdit() ||
        editing.contextKey !== contextKey ||
        editing.minute !== minutePeriod ||
        (editing.creating
          ? editing.idsKey !== idsKey || !projectDrawing(editing.drawing, candles, minutePeriod, candleOffset)
          : !list().some(item => item.id === editing!.id && !item.locked)));
    if (editorStale) {
      const discard = editing!.creating ? editing!.id : null;
      closeEditor();
      if (discard) {
        chart.removeOverlay({ id: overlayId(discard) });
        rendered.delete(discard);
      }
    } else if (!canEdit()) closeEditor();
    const visible = new Set<string>();
    if (draft) {
      chart.overrideOverlay({ id: overlayId(draft.id), mode: mode(), styles: appearance() });
    } else if (tool && !editor) {
      const id = crypto.randomUUID();
      draft = { id, tool };
      chart.createOverlay({
        ...overlay({ id, tool, points: [], locked: false }),
        onDrawing: ({ overlay }) => { if (tool === "ellipse") constrainEllipse(overlay.points); },
        onDrawEnd: ({ overlay: finished }) => {
          if (tool === "ellipse") constrainEllipse(finished.points);
          draft = null;
          drawingClick = true;
          settledAt = performance.now();
          rendered.set(id, { key: "", name: editableName(OVERLAYS[tool]) });
          props.onDrawingToolChange?.(null);
          const points = finished.points;
          if (!canEdit() || points.length !== stockChartDrawingPointCounts[tool] ||
              points.some(point => !Number.isFinite(point.timestamp) || !Number.isFinite(point.value))) {
            queueMicrotask(() => chart.removeOverlay({ id: overlayId(id) }));
            return;
          }
          const result: StockChartDrawing = { id, tool, locked: false, points: points.map(point => ({
            timeMillis: point.timestamp!, price: point.value!,
          })) };
          if (tool === "text") editText(result, true, points[0]!);
          else {
            emit(result, "create");
            choose(id);
          }
        },
      });
    }
    if (!props.drawingsHidden) for (const drawing of list()) {
      if (dragging?.id === drawing.id) {
        visible.add(drawing.id);
        continue;
      }
      const points = projectDrawing(drawing, candles, minute, offset);
      if (!points) continue;
      const options = overlay(drawing, points);
      const key = JSON.stringify([drawing, points, options.styles, options.lock, options.mode, options.needDefaultPointFigure]);
      visible.add(drawing.id);
      const before = rendered.get(drawing.id);
      if (before?.key === key) continue;
      if (before && before.name !== options.name) chart.removeOverlay({ id: options.id });
      if (!chart.overrideOverlay(options)) {
        // overrideOverlay 返回的是「是否重绘」而非「是否存在」。
        if (!chart.getOverlays({ id: options.id }).length) chart.createOverlay(options);
      }
      rendered.set(drawing.id, { key, name: options.name });
    }
    for (const id of rendered.keys()) {
      if (!visible.has(id)) {
        chart.removeOverlay({ id: overlayId(id) });
        rendered.delete(id);
      }
    }
  }

  // 空白点击由画布捕获，覆层 onClick 先有机会标记本次事件。
  const clearSelection = () => {
    queueMicrotask(() => {
      if (!disposed && !drawingClick && !draft && selected) choose(null);
      drawingClick = false;
    });
  };
  chart.getDom(MAIN_PANE_ID, "main")?.addEventListener("click", clearSelection);
  return {
    sync,
    suppressDoubleClick: () => !!draft || !!editor || performance.now() - settledAt < DRAG_DBLCLICK_GUARD_MS,
    keydown(event: KeyboardEvent) {
      if (!canEdit() || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
      if (event.key === "Escape" && draft) {
        stopDraft();
        props.onDrawingToolChange?.(null);
      } else if ((event.key === "Delete" || event.key === "Backspace") && selected) {
        props.onDrawingsChange?.(list().filter(drawing => drawing.id !== selected), "remove");
        choose(null);
      } else return false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
    dispose() {
      disposed = true;
      container.removeEventListener("pointermove", readModifier, true);
      container.removeEventListener("pointerdown", readModifier, true);
      chart.getDom(MAIN_PANE_ID, "main")?.removeEventListener("click", clearSelection);
      closeEditor();
    },
  };
}
